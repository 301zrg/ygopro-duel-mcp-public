import { readFileSync } from "node:fs";
import type { CardData, CardLibrary } from "./cards.js";
import { TYPE } from "./protocol/constants.js";
import type { Deck } from "./room.js";

/** The first banlist of an lflist.conf, which is the one a 706 host uses by default. */
export function readLflist(path: string): { name: string; limits: Map<number, number> } {
  const limits = new Map<number, number>();
  let name = "";
  for (const raw of readFileSync(path, "utf8").replace(/^﻿/, "").split(/\r?\n/)) {
    if (raw.startsWith("!")) { if (name) break; name = raw.slice(1).trim(); continue; }
    const m = /^(\d+)\s+(\d)/.exec(raw);
    if (m && name) limits.set(Number(m[1]), Number(m[2]));
  }
  return { name, limits };
}

const EXTRA = TYPE.FUSION | TYPE.SYNCHRO | TYPE.XYZ | TYPE.LINK;

export interface DeckProblem { code?: number; name?: string; zone?: keyof Deck | "deck"; reason: string; }

/** Checks a deck the way a deck-checked OCG 706 room does, with errors a model can act on. */
export function checkDeck(deck: Deck, cards: CardLibrary, limits?: Map<number, number>): DeckProblem[] {
  const problems: DeckProblem[] = [];
  if (deck.main.length < 40 || deck.main.length > 60) problems.push({ zone: "main", reason: `Main Deck has ${deck.main.length} cards; it needs 40-60` });
  if (deck.extra.length > 15) problems.push({ zone: "extra", reason: `Extra Deck has ${deck.extra.length} cards; at most 15` });
  if (deck.side.length > 15) problems.push({ zone: "side", reason: `Side Deck has ${deck.side.length} cards; at most 15` });
  const counts = new Map<number, { n: number; card: CardData }>();
  for (const zone of ["main", "extra", "side"] as const) {
    for (const code of deck[zone]) {
      const card = cards.card(code);
      if (!card) { problems.push({ code, zone, reason: "not in this environment's card pool" }); continue; }
      if (!(card.ot & 1)) problems.push({ code, name: card.name, zone, reason: "not legal in the OCG" });
      if (card.type & TYPE.TOKEN) problems.push({ code, name: card.name, zone, reason: "tokens cannot be in a deck" });
      if (zone === "main" && card.type & EXTRA) problems.push({ code, name: card.name, zone, reason: "Fusion, Synchro and Xyz monsters belong in the Extra Deck" });
      if (zone === "extra" && !(card.type & EXTRA)) problems.push({ code, name: card.name, zone, reason: "only Fusion, Synchro and Xyz monsters go in the Extra Deck" });
      const root = card.alias && Math.abs(card.alias - card.code) < 20 ? card.alias : card.code;
      const entry = counts.get(root) ?? { n: 0, card: cards.card(root) ?? card };
      entry.n++;
      counts.set(root, entry);
    }
  }
  for (const [root, { n, card }] of counts) {
    const limit = limits?.get(root) ?? 3;
    if (n > limit) problems.push({ code: root, name: card.name, zone: "deck", reason: limit === 0 ? "Forbidden in this format" : `${n} copies; the limit is ${limit}` });
  }
  return problems;
}

export function limitOf(card: CardData, limits?: Map<number, number>) {
  const root = card.alias && Math.abs(card.alias - card.code) < 20 ? card.alias : card.code;
  return limits?.get(root) ?? 3;
}
