import test from "node:test";
import assert from "node:assert/strict";
import { CardLibrary } from "../src/cards.js";
import { DuelState } from "../src/state.js";

function msg(...parts: (number | [number, "u16" | "u32"])[]) {
  const out: number[] = [];
  for (const p of parts) {
    if (typeof p === "number") out.push(p);
    else { const b = Buffer.alloc(p[1] === "u16" ? 2 : 4); p[1] === "u16" ? b.writeUInt16LE(p[0]) : b.writeUInt32LE(p[0]); out.push(...b); }
  }
  return Buffer.from(out);
}
const u32 = (v: number): [number, "u32"] => [v, "u32"];
const u16 = (v: number): [number, "u16"] => [v, "u16"];

function started(self: number) {
  const s = new DuelState(new CardLibrary());
  s.apply(msg(4, self, 2, u32(8000), u32(8000), u16(40), u16(0), u16(40), u16(0)));
  return s;
}
const move = (code: number, from: number[], to: number[]) => msg(50, u32(code), ...from, ...to, u32(0));
const draw = (player: number, codes: number[]) => msg(90, player, codes.length, ...codes.map(u32));

test("the opponent's set card and hand stay hidden", () => {
  const s = started(0);
  s.apply(draw(1, [0, 0]));
  // The host blanks the code of a card the opponent sets.
  s.apply(move(0, [1, 2, 0, 0], [1, 8, 2, 0x0a]));
  const view = s.view();
  assert.equal(view.opponent.hand, undefined);
  assert.equal(view.opponent.hand_count, 1);
  assert.deepEqual(view.opponent.spell_trap_zones[2], { ref: "op:szone:2", name: "(hidden)", position: "facedown" });
});

test("a revealed opponent hand card is forgotten after a shuffle", () => {
  const s = started(0);
  s.apply(draw(1, [0, 0]));
  s.apply(msg(31, 1, 0, 1, u32(1234), 1, 2, 1));
  s.apply(msg(31, 1, 0, 1, u32(1234), 1, 2, 1));
  // Confirmed but face-down: not public hand information.
  assert.equal(s.view().opponent.revealed_hand!.length, 0);
  assert.equal(s.sides[1].hand[1].code, 1234);
  s.apply(msg(33, 1, 2, u32(0), u32(0)));
  assert.equal(s.sides[1].hand[1].code, 0);
  assert.match(s.events.map(e => e.text).join("\n"), /confirmed/);
});

test("materials follow their Xyz monster and leave on detach", () => {
  const s = started(0);
  s.apply(draw(0, [11, 12]));
  s.apply(move(11, [0, 2, 0, 0], [0, 4, 0, 1]));
  s.apply(move(12, [0, 2, 0, 0], [0, 4, 1, 1]));
  s.apply(move(500, [0, 0, 0, 0], [0, 4, 2, 1]));
  s.apply(move(11, [0, 4, 0, 1], [0, 0x84, 2, 0]));
  s.apply(move(12, [0, 4, 1, 1], [0, 0x84, 2, 0]));
  assert.deepEqual(s.view().you.monster_zones[2]!.materials, ["#11", "#12"]);
  s.apply(move(11, [0, 0x84, 2, 0], [0, 0x10, 0, 1]));
  assert.deepEqual(s.view().you.monster_zones[2]!.materials, ["#12"]);
  assert.equal(s.view().you.graveyard[0].code, 11);
});

test("a desync is reported instead of guessed", () => {
  const s = started(0);
  assert.throws(() => s.apply(move(1, [0, 4, 3, 1], [0, 0x10, 0, 1])), /desync/);
});

test("board changes carry only the fields that moved", async () => {
  const { diffView } = await import("../src/session.js");
  const a = { turn: 1, phase: "main1", you: { lp: 8000, hand: [1, 2] }, opponent: { lp: 8000, hand: undefined, hand_count: 5 }, chain: [] };
  const b = { turn: 1, phase: "battle", you: { lp: 8000, hand: [1] }, opponent: { lp: 7000, hand: undefined, hand_count: 5 }, chain: [] };
  assert.deepEqual(diffView(a, b), { phase: "battle", you: { hand: [1] }, opponent: { lp: 7000 } });
  assert.equal(diffView(a, a), undefined);
});

test("graveyard and banished send only appended cards; any other change sends the whole list", async () => {
  const { diffView } = await import("../src/session.js");
  const g = (...codes: number[]) => codes.map((code, i) => ({ ref: "me:grave:" + i, code }));
  const a = { you: { graveyard: g(1, 2), banished: [] }, opponent: { graveyard: g(5) } };
  const b = { you: { graveyard: g(1, 2, 3), banished: [{ ref: "me:banished:0", code: 9 }] }, opponent: { graveyard: g(6) } };
  assert.deepEqual(diffView(a, b), {
    you: { graveyard_added: [{ ref: "me:grave:2", code: 3 }], graveyard_count: 3, banished_added: [{ ref: "me:banished:0", code: 9 }], banished_count: 1 },
    opponent: { graveyard: g(6) },
  });
});

test("event history filters by turn and keeps the newest lines", async () => {
  const { eventHistory } = await import("../src/session.js");
  const events = [1, 1, 2, 3, 3, 3].map((turn, i) => ({ seq: i + 1, turn, text: "e" + (i + 1) }));
  assert.deepEqual(eventHistory(events, 3, 10), { from_turn: 3, lines: [{ turn: 3, text: "e4" }, { turn: 3, text: "e5" }, { turn: 3, text: "e6" }] });
  assert.deepEqual(eventHistory(events, 1, 2), { from_turn: 1, truncated: 4, lines: [{ turn: 3, text: "e5" }, { turn: 3, text: "e6" }] });
});

test("opponent confirmed_hand survives shuffle, avoids double counting, and clears on public leave", async () => {
  const { diffView } = await import("../src/session.js");
  const s = started(0);
  s.apply(draw(1, [0, 0]));
  // Confirm op:hand:1 twice before shuffle -> counted once.
  s.apply(msg(31, 1, 0, 1, u32(1234), 1, 2, 1));
  s.apply(msg(31, 1, 0, 1, u32(1234), 1, 2, 1));
  assert.deepEqual(s.view().opponent.confirmed_hand, ["#1234"]);
  // Shuffle clears slot identity but retains public confirmed_hand note.
  s.apply(msg(33, 1, 2, u32(0), u32(0)));
  const before = s.view();
  assert.deepEqual(before.opponent.confirmed_hand, ["#1234"]);
  // Playing the confirmed card publicly removes it, and diffView emits confirmed_hand: [].
  s.apply(move(1234, [1, 2, 0, 0], [1, 4, 2, 1]));
  const after = s.view();
  assert.equal(after.opponent.confirmed_hand, undefined);
  assert.deepEqual((diffView(before, after)?.opponent as Record<string, unknown>).confirmed_hand, []);
});

test("GY monsters expose disabled status and compact monster summary", () => {
  const s = started(0);
  s.apply(draw(0, [21502796]));
  s.apply(move(21502796, [0, 2, 0, 0], [0, 0x10, 0, 1]));
  // MSG_UPDATE_CARD on me:grave:0 with TYPE(monster) | LEVEL(2) | ATTRIBUTE(LIGHT=0x10) | RACE(Beast=0x4000) | ATTACK(200) | STATUS(0x1 disabled)
  const flag = 0x8 | 0x10 | 0x40 | 0x80 | 0x100 | 0x80000;
  const payload = msg(u32(flag), u32(0x21), u32(2), u32(0x10), u32(0x4000), u32(200), u32(0x1));
  s.apply(msg(7, 0, 0x10, 0, u32(payload.length + 4), ...payload));
  const gy = s.view().you.graveyard[0];
  assert.equal(gy.monster, "LIGHT Beast Lv2 ATK200");
  assert.equal(gy.disabled, true);
});

test("extra deck diffs emit extra_changed instead of resending all groups", async () => {
  const { diffView } = await import("../src/session.js");
  const a = { you: { extra: [{ name: "A", code: 1, count: 3 }, { name: "B", code: 2, count: 1 }, { name: "C", code: 3, count: 1 }, { name: "D", code: 4, count: 1 }] } };
  const b = { you: { extra: [{ name: "A", code: 1, count: 2 }, { name: "C", code: 3, count: 1 }, { name: "D", code: 4, count: 1 }] } };
  assert.deepEqual(diffView(a, b), {
    you: { extra_changed: [{ name: "A", code: 1, count: 2 }, { name: "B", code: 2, count: 0 }] },
  });
});

test("a search, shuffle and full Dustshoot reveal preserve real duplicates, not stale slots", async () => {
  const { coreQuestion } = await import("../src/decisions.js");
  const s = started(0);
  s.apply(draw(1, [0, 0, 0, 0]));
  s.apply(msg(31, 0, 0, 1, u32(1234), 1, 2, 3));
  const shuffle = msg(33, 1, 4, u32(0), u32(0), u32(0), u32(0));
  s.apply(shuffle);
  s.apply(msg(31, 0, 0, 1, u32(1234), 1, 2, 0));
  assert.deepEqual(s.view().opponent.confirmed_hand, ["#1234"]);
  s.apply(msg(31, 0, 0, 4, u32(5678), 1, 2, 2, u32(1234), 1, 2, 1, u32(1234), 1, 2, 0, u32(9999), 1, 2, 3));
  assert.deepEqual(s.view().opponent.confirmed_hand, ["#1234", "#1234", "#5678", "#9999"]);
  const select = () => coreQuestion(msg(15, 0, 0, 1, 1, 2, u32(0), 1, 2, 3, 0, u32(0), 1, 2, 0, 0),
    { self: 0, state: s, cards: new CardLibrary() })!.choices.map(c => c.card);
  assert.deepEqual(select(), ["#9999", "#1234"]);
  s.apply(shuffle);
  assert.deepEqual(select(), ["(hidden)", "(hidden)"]);
  s.apply(move(0, [1, 2, 1, 0], [1, 8, 2, 10]));
  assert.equal(s.view().opponent.confirmed_hand, undefined);
});

test("a new attack replaces stale damage timing and its marker resets next turn", () => {
  const s = started(0);
  s.apply(draw(1, [0]));
  s.apply(move(1111, [1, 2, 0, 0], [1, 4, 2, 1]));
  s.timing = "previous damage step";
  s.apply(msg(110, 1, 4, 2, 1, 0, 0, 0, 0));
  assert.match(s.timing!, /Attack: .*direct/);
  assert.deepEqual(s.view().opponent.attacked, ["op:mzone:2"]);
  s.apply(msg(40, 0));
  assert.deepEqual(s.view().opponent.attacked, []);
});

test("optional synchro arithmetic needs one face-up tuner and at least one non-tuner", () => {
  const s = started(0);
  s.apply(draw(0, [11, 12, 13, 14]));
  for (let i = 0; i < 4; i++) {
    s.apply(move(11 + i, [0, 2, 0, 0], [0, 4, i, i === 3 ? 8 : 1]));
    Object.assign(s.sides[0].mzone[i]!.q, { type: i ? 1 : 0x1001, level: i === 1 ? 7 : 1 });
  }
  assert.deepEqual(s.synchroSums(9).sums, [["me:mzone:0", "me:mzone:1", "me:mzone:2"]]);
  assert.deepEqual(s.synchroSums(7).sums, []);
});

test("compact siding does not consume first-seen card text and full refresh restores Extra", async () => {
  const { Session } = await import("../src/session.js");
  const { sideQuestion } = await import("../src/decisions.js");
  const cards = new CardLibrary();
  const deck = { main: [1], extra: [2], side: [3] };
  const sess = new Session(deck, cards);
  sess.compact = true;
  sess.duel.apply(msg(4, 0, 2, u32(8000), u32(8000), u16(40), u16(0), u16(40), u16(0)));
  sess.state();
  sess.duel.apply(msg(40, 0));
  sess.duel.apply(msg(41, u16(4)));
  sess["decisions"].open({ ...sideQuestion(deck, cards, () => {}), kind: "main_phase" });
  const refresh = JSON.parse(JSON.stringify(sess.state()));
  assert.equal(refresh.board, undefined);
  assert.deepEqual(refresh.board_changes, { turn: 1, turn_player: "you", phase: "main_1" });
  sess.requestFullBoard();
  assert.deepEqual(JSON.parse(JSON.stringify(sess.state())).board.you.extra, []);
  sess["decisions"].invalidate();
  sess["seenCodes"].clear();
  sess["decisions"].open(sideQuestion(deck, cards, () => {}));
  assert.equal(sess.state().main_types!.unknown, 1);
  assert.equal(sess["seenCodes"].has(3), false);
});

test("compact states keep deltas across turns but reset at the start of every BO3 game", async () => {
  const { Session } = await import("../src/session.js");
  const sess = new Session({ main: [], extra: [], side: [] }, new CardLibrary());
  sess.compact = true;
  sess.chainSetting = "default";
  const start = msg(4, 0, 2, u32(8000), u32(8000), u16(40), u16(0), u16(40), u16(0));
  const receive = (data: Buffer) => sess["receiveGame"](data);
  receive(start);
  receive(msg(40, 1));
  receive(draw(0, [10]));
  receive(move(10, [0, 2, 0, 0], [0, 0x10, 0, 1]));
  assert.ok(sess.state().board);
  receive(msg(40, 0));
  receive(msg(41, u16(4)));
  receive(draw(0, [20]));
  const delta = sess.state();
  assert.equal(delta.board, undefined);
  assert.equal(delta.board_changes?.turn, 2);
  assert.deepEqual(Object.keys(delta.board_changes!.you!), ["hand", "hand_count", "deck_count"]);
  sess.requestFullBoard();
  const full = JSON.parse(JSON.stringify(sess.state())).board;
  assert.equal(full.you.graveyard.length, 1);
  assert.equal(sess.state().board, "unchanged");
  receive(start);
  assert.deepEqual(JSON.parse(JSON.stringify(sess.state())).board.you.graveyard, []);
  sess.fullBoard = true;
  assert.ok(sess.state().board);
});

test("surrender returns the current side prompt or final result without submitting a stale choice", async () => {
  const { Session } = await import("../src/session.js");
  const { lobbyQuestion } = await import("../src/decisions.js");
  const { STOC } = await import("../src/room.js");
  const sess = new Session({ main: [], extra: [], side: [] }, new CardLibrary());
  const previous = sess["decisions"].open(lobbyQuestion("turn")).prompt_id;
  sess["receive"](STOC.game, msg(5, 0, 0));
  sess["receive"](STOC.changeSide, Buffer.alloc(0));
  const stale = await sess.submit(previous, ["go_first"], 1000, undefined, "off_this_turn");
  assert.equal(stale.receipt.status, "stale");
  assert.equal(stale.next?.prompt?.kind, "side_deck");
  assert.equal(sess.decisionsMade, 0);
  assert.equal(sess["chainOverride"], undefined);
  await assert.rejects(sess.submit("foreign", ["keep"], 0), /foreign/);
  const side = stale.next!.prompt!.prompt_id;
  assert.equal(sess.state().prompt?.prompt_id, side);
  sess["receive"](STOC.duelEnd, Buffer.alloc(0));
  assert.equal((await sess.submit(side, ["keep"], 0)).next?.status, "ended");
});

test("Chaos Sorcerer confirms only forced GY materials, leaving alternatives and position manual", async () => {
  const { Session } = await import("../src/session.js");
  const sess = new Session({ main: [], extra: [], side: [] }, new CardLibrary());
  sess.autoDelayMs = [0, 0];
  sess.chainSetting = "default";
  sess["seat"].controller = 0;
  const writes: number[][] = [];
  sess["write"] = async (_, bytes) => { writes.push([...bytes]); };
  const receive = (data: Buffer) => sess["receiveGame"](data);
  receive(msg(4, 0, 2, u32(8000), u32(8000), u16(40), u16(0), u16(40), u16(0)));
  const submit = (id: string) => sess.submit(sess.state().prompt!.prompt_id, [id], 0);
  const summon = async (code = 9596126) => {
    receive(msg(11, 0, 0, 1, u32(code), 0, 2, 0, 0, 0, 0, 0, 0, 1, 0));
    await submit("0");
  };
  const entry = (seq: number) => [...msg(u32(seq + 10), 0, 16, seq, 1)];
  const pick = (available: number[], selected: number[]) => receive(msg(26, 0, 0, 1, 2, 2,
    available.length, ...available.flatMap(entry), selected.length, ...selected.flatMap(entry)));

  await summon();
  pick([0, 1], []);
  pick([1], [0]);
  receive(msg(19, 0, u32(9596126), 5));
  const state = sess.state();
  assert.deepEqual(writes.slice(1), [[1, 0], [1, 0]]);
  assert.deepEqual(state.automatic_actions?.map(a => a.choices[0].ref), ["me:grave:0", "me:grave:1"]);
  assert.equal(state.prompt?.kind, "select_position");
  await submit("faceup_defense");

  await summon();
  pick([0, 1, 2], []);
  assert.equal(sess.state().prompt?.choices.length, 3);
  await submit("1");
  pick([2], [1]);
  assert.equal(sess.state().automatic_actions?.[0].choices[0].ref, "me:grave:2");

  await summon();
  pick([0, 1, 2], []);
  await submit("0");
  pick([1, 2], [0]);
  assert.equal(sess.state().prompt?.choices.length, 3);
  await submit("cancel");
  await summon(1234);
  pick([0, 1], []);
  assert.equal(sess.state().prompt?.kind, "select_cards_one_by_one");
});

test("full state restores BO3 context and a one-turn chain filter keeps responses and triggers", async () => {
  const { Session } = await import("../src/session.js");
  const sess = new Session({ main: [], extra: [], side: [] }, new CardLibrary());
  sess.compact = true;
  sess.chainSetting = "default";
  sess.autoDelayMs = [0, 0];
  sess["hostInfo"] = { mode: 1, banlist: 0, master_rule: 2, time_limit_sec: 180 };
  sess["seat"].controller = sess["seat"].seat = 0;
  sess["write"] = async () => {};
  const receive = (data: Buffer) => sess["receiveGame"](data);
  receive(msg(4, 0, 2, u32(8000), u32(8000), u16(40), u16(0), u16(40), u16(0)));
  receive(msg(40, 0));
  receive(msg(11, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0));
  const initial = sess.state();
  await sess.submit(initial.prompt!.prompt_id, ["1"], 0, undefined, "chain_only_this_turn");
  receive(msg(40, 1));
  const chain = (special: number, forced = 0) =>
    msg(16, 0, 1, special, u32(0), u32(0), 0, forced, u32(97268402), 0, 2, 0, 0, u32(0));
  receive(chain(1));
  assert.equal(sess.state().status, "waiting");
  receive(chain(0x7f));
  const trigger = sess.state();
  assert.equal(trigger.prompt?.kind, "chain");
  assert.equal(trigger.match, undefined);
  sess.requestFullBoard();
  const restored = sess.state();
  assert.equal(restored.seat, 0);
  assert.deepEqual(restored.match, initial.match);
  assert.equal(restored.chain_timing?.override?.targetTurn, 2);
  assert.equal(restored.prompt?.prompt_id, trigger.prompt?.prompt_id);
  await sess.submit(trigger.prompt!.prompt_id, ["pass"], 0);
  receive(chain(1, 1));
  assert.equal(sess.state().automatic_actions?.[0].answer[0], "0");
  receive(msg(70, u32(123), 1, 4, 0, 0, 1, 4, 0, u32(0), 1));
  receive(msg(71, 1));
  receive(chain(0));
  const response = sess.state().prompt!;
  assert.equal(response.kind, "chain");
  await sess.submit(response.prompt_id, ["pass"], 0);
  receive(msg(74));
  receive(msg(40, 0));
  receive(chain(1));
  assert.equal(sess.state().prompt?.kind, "chain");
});
