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
  assert.equal(refresh.board.you.extra_unchanged, true);
  sess.requestFullBoard();
  assert.deepEqual(JSON.parse(JSON.stringify(sess.state())).board.you.extra, []);
  sess["decisions"].invalidate();
  sess["seenCodes"].clear();
  sess["decisions"].open(sideQuestion(deck, cards, () => {}));
  assert.equal(sess.state().main_types!.unknown, 1);
  assert.equal(sess["seenCodes"].has(3), false);
});
