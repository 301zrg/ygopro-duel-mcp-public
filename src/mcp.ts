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
  "select-zone": { type: "boolean" }, "wait-ms": { type: "string", default: "45000" },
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
// The wait ends the moment a decision arrives; the configured timeout never slows play.
const WAIT_MS = Number(values["wait-ms"]);
if (!Number.isInteger(WAIT_MS) || WAIT_MS < 1000 || WAIT_MS > 90000) throw new Error("--wait-ms must be 1000-90000");
const mcp = new McpServer({ name: "ygopro-duel-mcp", version: "0.4.0" }, {
  instructions: "OCG 2011-03 MR2: first player draws, no ignition priority, one shared field spell. Decide manually without scripts or asking between moves. Trust legal choices. Join once, wait if waiting, submit for each decision through BO3 siding until ended, then leave. Apply board_changes and events to the last board. Restore lost context with get_state(full_board=true).",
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
      appendFileSync(file, JSON.stringify({ at: new Date(started).toISOString(), tool: name, args: name === "join_room" ? { ...args[0] as object, room: undefined } : args[0], ms: Date.now() - started,
        bytes: Buffer.byteLength(JSON.stringify(out)), text_bytes: Buffer.byteLength(out.content?.[0]?.text ?? ""), size_unit: "utf8", error: out.isError ? out.content?.[0]?.text : undefined, status: next?.status,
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
  next.autoPlace = !values["select-zone"];
  next.compact = true;
  next.chainSetting = values["chain-mode"] === "all" || values["chain-mode"] === "default" ? values["chain-mode"] : "ask";
  try {
    const joined = await next.join({ ...resolveRoom({ port, host, room }), name }, extra.signal);
    return result({ ...joined, guide: [
      "Refs are me/op:zone:zero-based index, :m1 is Xyz material. graveyard_added/banished_added append, extra_changed replaces counts (0 removes). Deltas continue across turns. Use get_state(full_board=true) to resync.",
      "Submit choice IDs: one, some (min..max), order (all), card_code (code or exact name), or cancel_id alone. Accepted submissions return the next state. Only ended ends a match.",
      "Use card_text for missing texts, including during siding. Normal placement and forced answers are automatic. Turn overrides on end_turn/end_phase apply to the next turn."
    ], main_deck: zoneSummary(deck.main) });
  }
  catch (error) { if (session === next) session = undefined; return failure(error); }
});

mcp.registerTool("get_state", {
  description: "Read this seat's new events and current prompt without waiting. full_board=true returns the whole board (both fields, graveyards, banished, your hand and Extra Deck) plus seat, match score and chain timing for this live session. history_from_turn=N also returns this game's event log from turn N on, to recall what was played, revealed or searched.",
  inputSchema: {
    synchro_level: z.number().int().min(2).max(12).optional().describe("Show level sums for one Tuner plus non-Tuners on your field. Arithmetic only."),
    full_board: z.boolean().default(false),
    history_from_turn: z.number().int().min(1).optional(),
    history_limit: z.number().int().min(1).max(1000).default(300).describe("Most history lines to return; the newest are kept."),
  },
}, ({ full_board, synchro_level, history_from_turn, history_limit }) => {
  try {
    const s = active();
    if (full_board) s.requestFullBoard();
    return result({ ...s.state(), ...(synchro_level ? { synchro: s.duel.synchroSums(synchro_level) } : {}), ...(history_from_turn ? { history: s.history(history_from_turn, history_limit) } : {}) });
  } catch (e) { return failure(e); }
});

mcp.registerTool("wait_decision", {
  description: `Wait (up to ${WAIT_MS / 1000} s, returning as soon as anything is to decide) until this seat must decide or the duel ends. If status is still 'waiting', call it again.`,
  inputSchema: {},
}, async (_args, extra) => { try { return result(await active().wait(WAIT_MS, extra.signal)); } catch (e) { return failure(e); } });

mcp.registerTool("submit_decision", {
  description: "Answer the current prompt with a list of choice ids (see prompt.answer for the shape). Returns the next state. stale_prompt_id means the host moved on and the answer was not sent.",
  inputSchema: {
    prompt_id: z.string(),
    // SELECT_COUNTER carries a uint16 total and accepts one id per counter.
    answer: z.union([z.array(z.string()).max(0xffff), z.string()]).describe("Choice ids, e.g. [\"3\"] or [\"0\",\"2\"]; or a card code/name for declare_card."),
    chain_mode: z.enum(["default", "all_this_turn", "chain_only_this_turn", "off_until_battle", "off_until_end", "off_this_turn"]).optional()
      .describe("'chain_only_this_turn' skips optional openers (including summon and attack windows), keeping responses and trigger choices. 'all_this_turn' asks every timing. 'off_until_battle'/'off_until_end'/'off_this_turn' auto-passes optional chains (never mandatory triggers) until that phase or next turn. Setting on end_turn/end_phase targets the next turn."),
  },
}, async ({ prompt_id, answer, chain_mode }, extra) => {
  try {
    const list = (Array.isArray(answer) ? answer : [answer]).map(String);
    const res = await active().submit(prompt_id, list, WAIT_MS, extra.signal, chain_mode);
    return result(res.next ?? res);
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

const zoneSummary = (list: number[]) => {
  const counts = new Map<number, number>();
  for (const code of list) counts.set(code, (counts.get(code) ?? 0) + 1);
  return [...counts].map(([code, count]) => ({ name: cards.name(code) ?? "?", count }));
};

const deckView = (d: Deck, includeSide = true) => ({
  main_count: d.main.length, extra_count: d.extra.length, side_count: d.side.length,
  ...Object.fromEntries((includeSide ? ["main", "extra", "side"] as const : ["main", "extra"] as const).map(zone => {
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

mcp.registerTool("get_deck", {
  description: "Show this seat's active Main and Extra Deck (reflects post-siding changes during a match). Pass include_side=true to also list Side Deck cards.",
  inputSchema: { include_side: z.boolean().default(false) },
}, ({ include_side }) => {
  const current = session?.currentDeck ?? deck;
  return current ? result(deckView(current, include_side)) : failure("No deck set yet.");
});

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
