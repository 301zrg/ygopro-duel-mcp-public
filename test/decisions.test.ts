import test from "node:test";
import assert from "node:assert/strict";
import { CardLibrary } from "../src/cards.js";
import { Decisions, chainModeQuestion, coreQuestion, lobbyQuestion, sideQuestion, type Ctx } from "../src/decisions.js";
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
  const q = chainModeQuestion(3, false);
  assert.deepEqual([...q.encode(["all"])], [1]);
  assert.deepEqual([...q.encode(["default"])], [0]);
});
