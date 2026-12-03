import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CardLibrary } from "../src/cards.js";
import { readYdk } from "../src/deck.js";
import { checkDeck, readLflist } from "../src/deckcheck.js";

// Set YGO_ENV to test against a real 1103 card database and banlist.
const env = process.env.YGO_ENV;
const sample = new URL("../../data/starter.ydk", import.meta.url);

test("deck check names the card, zone and reason", { skip: !env }, () => {
  const cards = new CardLibrary(join(env!, "zh-CN", "cards.cdb"));
  const { name, limits } = readLflist(join(env!, "lflist.conf"));
  assert.equal(name, "2011.3.1");
  const deck = readYdk(readFileSync(sample, "utf8"));
  assert.deepEqual(checkDeck(deck, cards, limits), []);
  const forbidden = [...limits].find(([, n]) => n === 0)![0];
  const bad = { main: [...deck.main.slice(0, 39), forbidden], extra: [deck.main[0]], side: [99999999] };
  const problems = checkDeck(bad, cards, limits);
  assert.ok(problems.some(p => p.code === forbidden && /Forbidden/.test(p.reason)));
  assert.ok(problems.some(p => p.zone === "extra" && /only Fusion/.test(p.reason)));
  assert.ok(problems.some(p => p.code === 99999999 && /pool/.test(p.reason)));
  const four = { main: [...deck.main.slice(0, 36), ...Array(4).fill(deck.main[0])], extra: [], side: [] };
  assert.ok(checkDeck(four, cards, limits).some(p => /copies/.test(p.reason)));
  cards.close();
});
