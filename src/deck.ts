import type { Deck } from "./room.js";

export function readYdk(text: string): Deck {
  const deck: Deck = { main: [], extra: [], side: [] };
  let section: keyof Deck | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "#main") section = "main";
    else if (line === "#extra") section = "extra";
    else if (line === "!side") section = "side";
    else if (!line || line.startsWith("#")) continue;
    else {
      const code = Number(line);
      if (!section || !/^\d+$/.test(line) || code < 1 || code > 0xffffffff) throw new Error("Invalid YDK card: " + line);
      deck[section].push(code);
    }
  }
  return deck;
}

export function writeYdk(deck: Deck): string {
  return ["#created by ygopro-duel-mcp", "#main", ...deck.main, "#extra", ...deck.extra, "!side", ...deck.side, ""].join(String.fromCharCode(10));
}
