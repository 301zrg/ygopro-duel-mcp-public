import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { CardLibrary, cardSheet } from "./cards.js";
import { isAnswerError } from "./decisions.js";
import { readYdk } from "./deck.js";
import { checkDeck, limitOf, readLflist } from "./deckcheck.js";
import { resolveRoom } from "./defaults.js";
import { defaultEnvironment } from "./environment.js";
import type { Deck } from "./room.js";
import { Session } from "./session.js";

const { values } = parseArgs({ options: {
  deck: { type: "string" }, cards: { type: "string" }, strings: { type: "string" },
  env: { type: "string" }, lang: { type: "string", default: "zh-CN" }, lflist: { type: "string" },
  "card-text": { type: "string", default: "first" }, strict: { type: "boolean" }, log: { type: "string" }, "chain-mode": { type: "string", default: "ask" }, "auto-delay-ms": { type: "string", default: "300-700" },
  "no-default-env": { type: "boolean" },
} });
const useDefaults = !values["no-default-env"] && !values.env && !values.cards && !values.strings && !values.lflist;
const environment = values.env ?? (useDefaults ? await defaultEnvironment(values.lang!) : undefined);
const cdb = values.cards ?? (environment ? join(environment, values.lang!, "cards.cdb") : undefined);
if (cdb && !existsSync(cdb)) throw new Error("card database not found: " + cdb);
const cards = new CardLibrary(cdb, values.strings);
const lfPath = values.lflist ?? (environment ? join(environment, "lflist.conf") : undefined);
const banlist = lfPath && existsSync(lfPath) ? readLflist(lfPath) : undefined;
const deckFile = values.deck ?? (useDefaults ? new URL("../../data/starter.ydk", import.meta.url) : undefined);
let deck: Deck | undefined = deckFile ? readYdk(readFileSync(deckFile, "utf8")) : undefined;

let session: Session | undefined;
function active() {
  if (!session) throw new Error("Join a room first with join_room.");
  return session;
}
function result(value: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], structuredContent: value };
}
function failure(error: unknown) {
  return { isError: true, content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }] };
}

// Not a parameter: a model given the choice picked 2 s, got 'waiting' back and paid a whole extra turn of thinking per decision.
// The wait ends the moment a decision arrives, so the full 20 s never slows play.
const WAIT_MS = 20000;
const mcp = new McpServer({ name: "ygopro-duel-mcp", version: "0.2.0" }, {
  instructions: [
    "You play a Yu-Gi-Oh! duel (OCG, March 2011 card pool, Master Rule 2) as one seat in a YGOPro 706 room.",
    "Loop: join_room once, then wait_decision until status is 'decision'. Read 'board', 'events' (what happened since your last call) and 'prompt'.",
    "Answer with submit_decision using prompt_id and 'answer': a list of choice ids. prompt.answer says the shape:",
    "'one' = exactly one id; 'some' = between min and max ids; 'order' = every id in order; 'card_code' = one card code or exact name.",
    "cancel_id (when present) is a valid single answer, e.g. 'pass' for chains. submit_decision returns the next state; keep going until status is 'ended'.",
    "The first state has the whole 'board'; after that 'board_changes' lists only the fields that changed (e.g. you.hand, opponent.monster_zones, phase), and board is 'unchanged' when nothing moved. A graveyard or banished pile that only grew comes as graveyard_added / graveyard_count (banished_added / banished_count) with just the new cards. new_cards gives each card's text the first time you see it; card_text looks any card up.",
    "Whenever you are unsure of the position, or your earlier context was summarized or lost, call get_state with full_board=true (and history_from_turn to re-read what happened, e.g. which cards the opponent searched or revealed) before deciding. It costs no game time beyond the call.",
    "Refs like 'op:mzone:2' name a place: me/op, zone (hand, mzone, szone, grave, banished, extra, deck), index from 0; ':m1' is an Xyz material.",
    "In a best-of-three room 'match' shows the score; between games a side_deck prompt asks for swaps written '<out code>><in code>', or 'keep'. status becomes 'ended' only when the match is over.",
    "Cards with substantive post-March 2011 errata are already served with their active 2011 pre-errata text; general 2014 wording changes (e.g. 'until the End Phase' vs 'until the end of this turn') and March 2011 old rulings still apply. The choices in a prompt are exactly what the engine allows; trust them over the text.",
    "At the start of every turn a chain_mode prompt asks how to handle chances to chain this turn: 'all' asks you every time (hides what you hold, costs many decisions); 'default' asks only when one of your cards fits the current timing and passes the rest automatically, like the 706 client's default setting.",
    "Do not stop to ask the user between decisions; the duel has a timer.",
    "Judge every decision yourself from the current position. Do not write scripts, helpers or rules that answer prompts for you: chain_mode 'default' already passes the chances where you hold nothing.",
  ].join("\n"),
});

// --log <file>: one JSON line per tool call (time, tool, arguments, duration, size, status), to measure real clients.
if (values.log) {
  const file = values.log;
  const register = mcp.registerTool.bind(mcp) as (...a: unknown[]) => unknown;
  (mcp as unknown as { registerTool: unknown }).registerTool = (name: string, config: unknown, handler: (...a: unknown[]) => unknown) =>
    register(name, config, async (...args: unknown[]) => {
      const started = Date.now();
      const out = await handler(...args) as { isError?: boolean; structuredContent?: Record<string, unknown>; content?: { text?: string }[] };
      const sc = out.structuredContent, next = (sc?.next ?? sc) as Record<string, unknown> | undefined;
      appendFileSync(file, JSON.stringify({ at: new Date(started).toISOString(), tool: name, args: args[0], ms: Date.now() - started,
        bytes: JSON.stringify(out).length, error: out.isError ? out.content?.[0]?.text : undefined, status: next?.status,
        kind: (next?.prompt as { kind?: string } | undefined)?.kind, match: next?.match, result: next?.result }) + "\n");
      return out;
    });
}

mcp.registerTool("join_room", {
  description: "Join a two-player OCG 1103 ordinary room and ready the seat. Give the existing room name. Leave host and port unset for the community server. For local rooms, use host 127.0.0.1 and the port shown by the host.",
  inputSchema: {
    port: z.number().int().min(1).max(65535).optional(), name: z.string().min(1).max(19).default("[AI] Player"),
    host: z.string().min(1).optional(), room: z.string().max(19).default("").describe("The exact ordinary room name used by the player."),
  },
}, async ({ port, name, host, room }, extra) => {
  if (session) return failure("This process already owns a seat. Call leave_room first.");
  if (!deck) return failure("No deck yet. Build one with search_cards and set_deck, or start the server with --deck.");
  const problems = cdb ? checkDeck(deck, cards, banlist?.limits) : [];
  if (problems.length) return failure("The deck is not legal: " + JSON.stringify(problems));
  const next = session = new Session(deck, cards, values["card-text"] === "never" ? "never" : "first", !!values.strict);
  const [lo, hi = lo] = values["auto-delay-ms"]!.split("-").map(Number);
  next.autoDelayMs = [lo || 0, hi || 0];
  next.chainSetting = values["chain-mode"] === "all" || values["chain-mode"] === "default" ? values["chain-mode"] : "ask";
  try { return result(await next.join({ ...resolveRoom({ port, host, room }), name }, extra.signal)); }
  catch (error) { if (session === next) session = undefined; return failure(error); }
});

mcp.registerTool("get_state", {
  description: "Read this seat's new events and current prompt without waiting. full_board=true returns the whole board (both fields, graveyards, banished, your hand and Extra Deck) instead of only what changed. history_from_turn=N also returns this game's event log from turn N on, to recall what was played, revealed or searched.",
  inputSchema: {
    full_board: z.boolean().default(false),
    history_from_turn: z.number().int().min(1).optional(),
    history_limit: z.number().int().min(1).max(1000).default(300).describe("Most history lines to return; the newest are kept."),
  },
}, ({ full_board, history_from_turn, history_limit }) => {
  try {
    const s = active();
    if (full_board) s.requestFullBoard();
    return result({ ...s.state(), ...(history_from_turn ? { history: s.history(history_from_turn, history_limit) } : {}) });
  } catch (e) { return failure(e); }
});

mcp.registerTool("wait_decision", {
  description: "Wait (up to 20 s, returning as soon as anything is to decide) until this seat must decide or the duel ends. If status is still 'waiting', call it again.",
  inputSchema: {},
}, async (_args, extra) => { try { return result(await active().wait(WAIT_MS, extra.signal)); } catch (e) { return failure(e); } });

mcp.registerTool("submit_decision", {
  description: "Answer the current prompt with a list of choice ids (see prompt.answer for the shape). Returns the receipt and the next state.",
  inputSchema: {
    prompt_id: z.string(),
    answer: z.union([z.array(z.string()), z.string()]).describe("Choice ids, e.g. [\"3\"] or [\"0\",\"2\"]; or a card code/name for declare_card."),
  },
}, async ({ prompt_id, answer }, extra) => {
  try {
    const list = (Array.isArray(answer) ? answer : [answer]).map(String);
    return result(await active().submit(prompt_id, list, WAIT_MS, extra.signal));
  } catch (e) {
    if (isAnswerError(e)) return failure("Not a legal answer: " + (e as Error).message + ". The prompt is still open; answer again.");
    return failure(e);
  }
});

mcp.registerTool("card_text", {
  description: "Look up a card by code or exact name in this environment's card database (1103-era text).",
  inputSchema: { query: z.string().min(1) },
}, ({ query }) => {
  const c = cards.find(query);
  return c ? result(cardSheet(c)) : failure("No card found for " + query);
});

const deckView = (d: Deck) => ({
  main_count: d.main.length, extra_count: d.extra.length, side_count: d.side.length,
  ...Object.fromEntries((["main", "extra", "side"] as const).map(zone => {
    const counts = new Map<number, number>();
    for (const code of d[zone]) counts.set(code, (counts.get(code) ?? 0) + 1);
    return [zone, [...counts].map(([code, count]) => ({ code, name: cards.name(code) ?? "?", count }))];
  })),
  problems: checkDeck(d, cards, banlist?.limits),
});

mcp.registerTool("search_cards", {
  description: "Search this environment's card pool (OCG, March 2011) by name or text, with optional filters. Returns each card's limit under the banlist.",
  inputSchema: {
    text: z.string().optional().describe("Part of a card name or its text."),
    type: z.enum(["monster", "spell", "trap", "normal", "effect", "fusion", "ritual", "synchro", "xyz", "tuner", "quickplay", "continuous", "equip", "field", "counter", "flip", "spirit", "union", "dual", "toon"]).optional(),
    attribute: z.string().optional(), race: z.string().optional(), level: z.number().int().optional(),
    limit: z.number().int().min(1).max(50).default(20),
  },
}, (q) => result({ banlist: banlist?.name ?? null, cards: cards.search(q).map(c => ({ ...cardSheet(c), limit: limitOf(c, banlist?.limits) })) }));

mcp.registerTool("get_deck", { description: "Show the deck this seat will use, with any rule problems.", inputSchema: {} },
  () => deck ? result(deckView(deck)) : failure("No deck set yet."));

mcp.registerTool("set_deck", {
  description: "Replace the deck before joining a room. Give card codes per zone (repeat a code for each copy). Returns the deck and any problems to fix.",
  inputSchema: { main: z.array(z.number().int().positive()).max(60), extra: z.array(z.number().int().positive()).max(15).default([]), side: z.array(z.number().int().positive()).max(15).default([]) },
}, ({ main, extra, side }) => {
  if (session) return failure("Leave the room before changing decks.");
  const next: Deck = { main, extra, side };
  const view = deckView(next);
  if (!view.problems.length) deck = next;
  return result({ accepted: !view.problems.length, ...view });
});

mcp.registerTool("leave_room", { description: "Disconnect this seat.", inputSchema: {} }, () => {
  session?.close(); session = undefined; return result({ status: "left" });
});

await mcp.connect(new StdioServerTransport());
let stopped = false;
function stop() {
  if (stopped) return;
  stopped = true;
  session?.close("MCP client disconnected");
  cards.close();
  void mcp.close();
}
process.stdin.once("end", stop);
process.stdin.once("close", stop);
