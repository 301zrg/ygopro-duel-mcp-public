import test from "node:test";
import assert from "node:assert/strict";
import { CardLibrary } from "../src/cards.js";
import { automaticAnswer, Decisions, chainModeQuestion, coreQuestion, lobbyQuestion, sideQuestion, type Ctx } from "../src/decisions.js";
import { DuelState } from "../src/state.js";

const cards = new CardLibrary();
function ctx(self: number): Ctx {
  const state = new DuelState(cards);
  // MSG_START: self, rule, LP x2, deck/extra counts for both players.
  const start = Buffer.alloc(19);
  start[0] = 4; start[1] = self; start[2] = 2;
  start.writeInt32LE(8000, 3); start.writeInt32LE(8000, 7);
  start.writeUInt16LE(40, 11); start.writeUInt16LE(0, 13); start.writeUInt16LE(40, 15); start.writeUInt16LE(0, 17);
  state.apply(start);
  return { state, cards, self };
}

test("a pending or repeated submission writes a single response", async () => {
  const menu = new Decisions();
  const p = menu.open(lobbyQuestion("turn"));
  const sent: Buffer[] = [];
  let finish!: () => void;
  const writer = (_type: number, bytes: Buffer) => new Promise<void>(done => { sent.push(bytes); finish = done; });
  const first = menu.submit(p.prompt_id, ["go_first"], writer);
  assert.equal((await menu.submit(p.prompt_id, ["go_first"], writer)).status, "pending");
  await assert.rejects(menu.submit(p.prompt_id, ["go_second"], writer), /different/);
  finish();
  assert.equal((await first).status, "sent");
  assert.equal((await menu.submit(p.prompt_id, ["go_first"], writer)).status, "sent");
  assert.deepEqual(sent, [Buffer.from([1])]);
});

test("idle options keep engine indices and hide the opponent's hand", () => {
  const raw = Buffer.from([11,1, 2, 123,0,0,0,1,2,3, 99,0,0,0,0,2,4, 0,0,0,0,0, 0,1,0]);
  const q = coreQuestion(raw, ctx(1))!;
  assert.equal(q.choices[0].code, 123);
  assert.equal(q.choices[1].code, 99, "the host only sends codes this seat may see");
  assert.deepEqual(q.encode(["1"]), Buffer.from([0,0,1,0]));
  assert.equal(q.choices[2].action, "end_turn");
  assert.deepEqual(q.encode(["2"]), Buffer.from([7,0,0,0]));
  assert.throws(() => coreQuestion(raw, ctx(0)), /controller/);
  assert.throws(() => coreQuestion(raw.subarray(0,-1), ctx(1)));
  const withShuffle = Buffer.from(raw); withShuffle[withShuffle.length - 1] = 1;
  assert.ok(!coreQuestion(withShuffle, ctx(1))!.choices.some(c => c.action === "shuffle_hand"), "shuffling the hand is a human idle aid, not offered to the model");
});

test("select card validates count and supports cancel", () => {
  // MSG_SELECT_CARD player=0 cancelable=1 min=1 max=2 count=3
  const card = (code: number, loc: number, seq: number) => [code,0,0,0, 0,loc,seq,0];
  const raw = Buffer.from([15,0, 1,1,2,3, ...card(10,2,0), ...card(11,2,1), ...card(12,2,2)]);
  const c = ctx(0);
  const q = coreQuestion(raw, c)!;
  assert.equal(q.answer, "some");
  assert.deepEqual(q.encode(["0","2"]), Buffer.from([2,0,2]));
  assert.deepEqual(q.encode(["cancel"]), Buffer.from([255,255,255,255]));
  assert.throws(() => q.encode([]), /between/);
  assert.throws(() => q.encode(["0","0"]), /once/);
});

test("zones map to absolute players and skip occupied ones", () => {
  // self=1, flag: everything blocked except my monster zone 2 and opponent's spell zone 0.
  const flag = ~((1 << 2) | (1 << (16 + 8))) >>> 0;
  const raw = Buffer.alloc(7); raw[0] = 18; raw[1] = 1; raw[2] = 1; raw.writeUInt32LE(flag, 3);
  const q = coreQuestion(raw, ctx(1))!;
  assert.deepEqual(q.choices.map(c => c.id), ["me:mzone:2", "op:szone:0"]);
  assert.deepEqual(q.encode(["op:szone:0"]), Buffer.from([0, 8, 0]));
});

test("sum selection follows the engine's exact-sum rule", () => {
  const entry = (code: number, seq: number, param: number) => { const b = Buffer.alloc(11); b.writeUInt32LE(code); b[4] = 0; b[5] = 4; b[6] = seq; b.writeUInt32LE(param, 7); return [...b]; };
  const raw = Buffer.from([23, 0, 0, 8,0,0,0, 1, 3, 0, 3, ...entry(1,0,4), ...entry(2,1,4), ...entry(3,2,3)]);
  const q = coreQuestion(raw, ctx(0))!;
  assert.deepEqual(q.encode(["0","1"]), Buffer.from([2,0,1]));
  assert.throws(() => q.encode(["0","2"]), /exactly 8/);
});

test("host retry gives a new id; turn boundaries drop the retry source", async () => {
  const menu = new Decisions();
  const q = coreQuestion(Buffer.from([11,0,0,0,0,0,0,0,0,1,0]), ctx(0))!;
  const first = menu.open(q);
  await menu.submit(first.prompt_id, ["0"], async () => {});
  const retry = menu.retry();
  assert.notEqual(retry.prompt_id, first.prompt_id);
  assert.equal(retry.retry_of, first.prompt_id);
  assert.equal((await menu.submit(first.prompt_id, ["0"], async () => assert.fail())).status, "rejected_by_host");
  menu.invalidate();
  assert.throws(() => menu.retry(), /retry/i);
});

test("socket failure never replays an ambiguous write", async () => {
  const menu = new Decisions();
  const first = menu.open(lobbyQuestion("hand"));
  const send = async () => { throw new Error("disconnected"); };
  assert.equal((await menu.submit(first.prompt_id, ["paper"], send)).status, "unknown");
  assert.equal((await menu.submit(first.prompt_id, ["paper"], async () => assert.fail())).status, "unknown");
});

test("side deck swaps keep the multiset and refuse cards that are not there", () => {
  const current = { main: [1, 1, 2], extra: [] as number[], side: [3, 4] };
  let proposed: typeof current | undefined;
  const q = sideQuestion(current, cards, d => proposed = d);
  assert.equal(q.kind, "side_deck");
  const payload = q.encode(["1>3", "1>4"]);
  assert.deepEqual(proposed, { main: [3, 4, 2], extra: [], side: [1, 1] });
  assert.equal(payload.readUInt32LE(0), 3);
  assert.equal(payload.readUInt32LE(4), 2);
  assert.deepEqual(current.main, [1, 1, 2], "the current deck is not changed until the host accepts");
  assert.throws(() => q.encode(["2>9"]), /not \(or no longer\) in your Side Deck/);
  assert.throws(() => q.encode(["1>3", "1>3"]), /Side Deck/);
  assert.throws(() => q.encode(["1-3"]), /write each swap/);
  q.encode(["keep"]);
  assert.deepEqual(proposed, current);
});

test("default timing passes chain prompts with no fitting timing, never mandatory ones", () => {
  // MSG_SELECT_CHAIN: player, count, specount, hint0, hint1, then flag, forced, code, place(4), desc per entry.
  const chain = (specount: number, forced: number) => {
    const b = Buffer.alloc(1 + 1 + 1 + 1 + 8 + 14);
    b[0] = 16; b[1] = 0; b[2] = 1; b[3] = specount;
    b[12] = 0; b[13] = forced; b.writeUInt32LE(29401950, 14); b[18] = 0; b[19] = 0x08; b[20] = 0; b[21] = 0;
    return b;
  };
  const base = ctx(0);
  assert.equal(coreQuestion(chain(0, 0), { ...base, chainMode: "all" })!.auto, undefined);
  assert.deepEqual(coreQuestion(chain(0, 0), { ...base, chainMode: "default" })!.auto, ["pass"]);
  assert.equal(coreQuestion(chain(1, 0), { ...base, chainMode: "default" })!.auto, undefined);
  assert.equal(coreQuestion(chain(0x7f, 0), { ...base, chainMode: "default" })!.auto, undefined);
  assert.equal(coreQuestion(chain(0, 1), { ...base, chainMode: "default" })!.auto, undefined);
  assert.deepEqual(coreQuestion(chain(1, 0), { ...base, chainMode: "off" })!.auto, ["pass"]);
  assert.deepEqual(coreQuestion(chain(0x7f, 0), { ...base, chainMode: "off" })!.auto, ["pass"]);
  assert.equal(coreQuestion(chain(0, 1), { ...base, chainMode: "off" })!.auto, undefined);
  const q = chainModeQuestion(3, false);
  assert.deepEqual([...q.encode(["all"])], [1]);
  assert.deepEqual([...q.encode(["default"])], [0]);
});

test("forced answers skip only genuinely unique choices", () => {
  const idle = coreQuestion(Buffer.from([11,0,0,0,0,0,0,0,0,1,0]), ctx(0))!;
  assert.deepEqual(automaticAnswer(idle), ["0"]);
  const card = (code: number, seq: number) => [code,0,0,0, 0,2,seq,0];
  const raw = Buffer.from([15,0,0,2,2,2,...card(10,0),...card(11,1)]);
  assert.deepEqual(automaticAnswer(coreQuestion(raw, ctx(0))!), ["0","1"]);
  raw[2] = 1; // cancellation remains meaningful
  assert.equal(automaticAnswer(coreQuestion(raw, ctx(0))!), undefined);
  raw[2] = 0; raw[3] = 1;
  assert.equal(automaticAnswer(coreQuestion(raw, ctx(0))!), undefined);
  assert.equal(automaticAnswer(lobbyQuestion("turn")), undefined);
});

test("auto-placement only covers ordinary own-field single-zone choices", () => {
  const raw = (msg: number, count: number, allowed: number[]) => {
    const b = Buffer.from([msg,0,count,0,0,0,0]);
    b.writeUInt32LE(~allowed.reduce((mask, i) => mask | (1 << i), 0) >>> 0, 3);
    return coreQuestion(b, ctx(0))!;
  };
  const own = raw(18,1,[0,2,4]);
  assert.deepEqual(automaticAnswer(own), ["me:mzone:2"]);
  assert.equal(automaticAnswer(own,false), undefined);
  assert.deepEqual(automaticAnswer(raw(18,1,[8,9,12])), ["me:szone:1"]);
  assert.equal(automaticAnswer(raw(18,1,[16,17])), undefined);
  assert.equal(automaticAnswer(raw(18,1,[0,8])), undefined);
  assert.equal(automaticAnswer(raw(18,2,[0,1,2])), undefined);
  assert.equal(automaticAnswer(raw(24,1,[0,2])), undefined);
  assert.deepEqual(automaticAnswer(raw(18,1,[16]),false), ["op:mzone:0"]);
});

test("a unique validated sum is automatic but multiple sums are not", () => {
  const entry = (code: number, seq: number, param: number) => { const b = Buffer.alloc(11); b.writeUInt32LE(code); b[5] = 4; b[6] = seq; b.writeUInt32LE(param, 7); return [...b]; };
  const raw = (v: number) => Buffer.from([23,0,0,8,0,0,0,1,3,0,3,...entry(1,0,4),...entry(2,1,4),...entry(3,2,v)]);
  assert.deepEqual(automaticAnswer(coreQuestion(raw(3),ctx(0))!), ["0","1"]);
  assert.equal(automaticAnswer(coreQuestion(raw(4),ctx(0))!), undefined);
});

test("a rejected automatic answer reopens visibly instead of hanging", async () => {
  const menu = new Decisions();
  const q = coreQuestion(Buffer.from([11,0,0,0,0,0,0,0,0,1,0]), ctx(0))!;
  q.auto = automaticAnswer(q);
  const first = menu.open(q);
  assert.equal(menu.view(), undefined);
  await menu.submit(first.prompt_id, q.auto!, async () => {});
  menu.retry();
  assert.equal(menu.view()?.retry_of, first.prompt_id);
  assert.equal(menu.question?.auto, undefined);
});

test("duplicate Extra Deck special_summon choices are collapsed and keep the first engine index", () => {
  // MSG_SELECT_IDLECMD player=0: 0 ns, 3 sp (two copies of 50091196 in EXTRA + one 73580471 in EXTRA), 0 pos, 0 setM, 0 setST, 0 act, battle=0, end=1, shuffle=0
  const sp = (code: number, seq: number) => {
    const b = Buffer.alloc(7);
    b.writeUInt32LE(code, 0); b[4] = 0; b[5] = 0x40; b[6] = seq;
    return [...b];
  };
  const raw = Buffer.from([11, 0, 0, 3, ...sp(50091196, 0), ...sp(50091196, 1), ...sp(73580471, 2), 0, 0, 0, 0, 0, 1, 0]);
  const q = coreQuestion(raw, ctx(0))!;
  const sps = q.choices.filter(c => c.action === "special_summon");
  assert.equal(sps.length, 2);
  assert.deepEqual(sps.map(c => c.code), [50091196, 73580471]);
  // Engine index for the second distinct choice (73580471) is still i=2, command=1 -> (2 << 16) | 1
  const encoded = q.encode([sps[1].id]);
  assert.equal(encoded.readInt32LE(0), (2 << 16) | 1);
});

test("follow-up single-choice select_cards auto-confirms only when explicitly allowed", () => {
  const card = (code: number, seq: number) => [code, 0, 0, 0, 0, 4, seq, 0];
  // cancelable=1, min=1, max=1, count=1
  const single = Buffer.from([15, 0, 1, 1, 1, 1, ...card(10, 0)]);
  assert.equal(automaticAnswer(coreQuestion(single, ctx(0))!, true, false), undefined);
  assert.deepEqual(automaticAnswer(coreQuestion(single, ctx(0))!, true, true), ["0"]);
  // cancelable=1, min=1, max=1, count=2 -> stays manual even when allowed
  const two = Buffer.from([15, 0, 1, 1, 1, 2, ...card(10, 0), ...card(11, 1)]);
  assert.equal(automaticAnswer(coreQuestion(two, ctx(0))!, true, true), undefined);
});
