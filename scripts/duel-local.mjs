// Local regression driver: start a loopback 706 host, run two independent stdio MCP
// servers (one per seat) and answer every prompt with a random legal choice.
// Usage: node scripts/duel-local.mjs --host <ygopro-loopback.exe> --resources <dir>
//          --deck <a.ydk> [--deck2 <b.ydk>] [--cards <cards.cdb>] [--duels N] [--seed N] [--log file]
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({ options: {
  host: { type: "string" }, resources: { type: "string" }, deck: { type: "string" }, deck2: { type: "string" }, "deck-dir": { type: "string" },
  cards: { type: "string" }, duels: { type: "string", default: "1" }, seed: { type: "string" },
  "chain-mode": { type: "string", default: "ask" }, "select-zone": { type: "boolean" },
  log: { type: "string" }, mode: { type: "string", default: "0" }, "via-set-deck": { type: "boolean" }, "max-decisions": { type: "string", default: "3000" }, time: { type: "string", default: "0" },
} });
if (!values.host || !values.resources || !(values.deck || values["deck-dir"])) throw new Error("--host, --resources and --deck or --deck-dir are required");
const pool = values["deck-dir"] ? readdirSync(values["deck-dir"]).filter(f => f.endsWith(".ydk")).map(f => join(values["deck-dir"], f)) : [];

let seed = Number(values.seed ?? Date.now() % 2147483647) || 1;
const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
const pick = list => list[Math.floor(random() * list.length)];
const log = line => {
  if (values.log) appendFileSync(values.log, line + "\n");
};
if (values.log) writeFileSync(values.log, "");

function startHost() {
  // port 0, first banlist, OCG, single, MR2, deck checks, shuffle, LP, hand, draw, time, replay
  const args = ["0", "0", "0", values.mode, "2", "F", "F", "8000", "5", "1", values.time, "0"];
  const child = spawn(resolve(values.host), args, { cwd: resolve(values.resources), stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  return new Promise((ok, fail) => {
    let text = "";
    const timer = setTimeout(() => fail(new Error("host did not report a port")), 10000);
    child.stdout.on("data", chunk => {
      text += chunk;
      const line = text.split(/\r?\n/)[0];
      if (text.includes("\n") && /^\d+$/.test(line.trim())) { clearTimeout(timer); ok({ child, port: Number(line.trim()) }); }
    });
    child.once("exit", code => fail(new Error("host exited " + code)));
  });
}

async function startSeat(deck, viaSetDeck = false) {
  const args = [join(root, "dist/src/mcp.js"), "--strict", "--auto-delay-ms", "0", ...(viaSetDeck ? [] : ["--deck", resolve(deck)])];
  args.push("--chain-mode", values["chain-mode"]);
  if (values["select-zone"]) args.push("--select-zone");
  if (values.cards) args.push("--cards", resolve(values.cards));
  else args.push("--no-default-env");
  const client = new Client({ name: "duel-local", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args, stderr: "inherit" }));
  if (viaSetDeck) {
    // Exercise the deck-building path: send the YDK through set_deck.
    const zones = { main: [], extra: [], side: [] };
    let zone;
    for (const line of readFileSync(deck, "utf8").split("\n")) {
      const t = line.trim();
      if (["#main", "#extra", "!side"].includes(t)) zone = t.slice(1);
      else if (/^\d+$/.test(t) && zone) zones[zone].push(Number(t));
    }
    const r = await call(client, "set_deck", zones);
    if (!r.accepted) throw new Error("set_deck refused: " + JSON.stringify(r.problems));
  }
  return client;
}

async function call(client, name, args = {}) {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 });
  if (r.isError) throw new Error(`${name} failed: ${r.content?.[0]?.text}`);
  return r.structuredContent;
}

// Build a random legal answer from the prompt's own constraints.
export function randomAnswer(prompt) {
  const ids = prompt.choices.map(c => c.id);
  if (prompt.kind === "side_deck") {
    const main = prompt.choices.filter(c => c.zone === "main"), side = prompt.choices.filter(c => c.zone === "side");
    if (!side.length || random() < 0.3) return ["keep"];
    return Array.from({ length: 1 + Math.floor(random() * 2) }, () => `${pick(main).code}>${pick(side).code}`);
  }
  const cancel = prompt.cancel_id ? [prompt.cancel_id] : [];
  switch (prompt.answer) {
    case "one": {
      const preferred = prompt.choices.filter(c => !["end_turn", "pass", "main_2", "end_phase"].includes(c.action));
      // Keep the duel moving: sometimes stop doing things.
      if (preferred.length && random() < 0.7) return [pick(preferred).id];
      return [pick(ids)];
    }
    case "some": {
      if (cancel.length && random() < 0.1) return cancel;
      const want = prompt.min + Math.floor(random() * (prompt.max - prompt.min + 1));
      const shuffled = [...ids].sort(() => random() - 0.5);
      return shuffled.slice(0, want);
    }
    case "order": return [...ids].sort(() => random() - 0.5);
    case "card_code": return [String(pick(prompt.examples ?? [0]))];
    default: throw new Error("unknown answer shape " + prompt.answer);
  }
}

async function playSeat(name, client, stats) {
  let state = await call(client, "wait_decision");
  for (;;) {
    if (["ended", "closed", "unsupported"].includes(state.status)) return state;
    if (state.status !== "decision") { state = await call(client, "wait_decision"); continue; }
    const prompt = state.prompt;
    if (++stats.decisions > Number(values["max-decisions"])) throw new Error("too many decisions");
    stats.kinds[prompt.kind] = (stats.kinds[prompt.kind] ?? 0) + 1;
    let answer = randomAnswer(prompt);
    log(JSON.stringify({ seat: name, state, answer }));
    const started = Date.now();
    let r;
    try {
      r = await call(client, "submit_decision", { prompt_id: prompt.prompt_id, answer });
    } catch (error) {
      // Our own sum/tribute guesses may be rejected locally; retry with a fresh random answer.
      if (/Not a legal answer|invalid|not legal|must|sum|exactly|between/.test(String(error))) { stats.localRejects++; continue; }
      throw error;
    }
    stats.ms.push(Date.now() - started);
    if (r.receipt && r.receipt.status !== "sent") throw new Error("receipt " + JSON.stringify(r.receipt));
    state = r.receipt ? (r.next ?? await call(client, "wait_decision")) : r;
    if (state.prompt?.retry_of) stats.retries++;
  }
}

const summary = [];
for (let duel = 0; duel < Number(values.duels); duel++) {
  const { child, port } = await startHost();
  const seats = [];
  const decks = pool.length ? [pool[(2 * duel) % pool.length], pool[(2 * duel + 1) % pool.length]] : [values.deck, values.deck2 ?? values.deck];
  try {
    seats.push(await startSeat(decks[0]), await startSeat(decks[1], values["via-set-deck"]));
    await Promise.all(seats.map((c, i) => call(c, "join_room", { port, name: "[AI] seat" + i })));
    const stats = { decisions: 0, kinds: {}, ms: [], retries: 0, localRejects: 0 };
    const results = await Promise.all(seats.map((c, i) => playSeat("seat" + i, c, stats)));
    const ms = stats.ms.sort((a, b) => a - b);
    const row = { duel, seed: values.seed, results: results.map(r => ({ status: r.status, reason: r.reason, result: r.result, turn: r.turn })),
      decisions: stats.decisions, retries: stats.retries, local_rejects: stats.localRejects, kinds: stats.kinds,
      median_ms: ms[Math.floor(ms.length / 2)], max_ms: ms.at(-1) };
    summary.push(row);
    console.log(JSON.stringify(row));
  } catch (error) {
    const row = { duel, decks, error: String(error) };
    summary.push({ ...row, results: [{ status: "error" }] });
    console.log(JSON.stringify(row));
  } finally {
    for (const c of seats) await c.close().catch(() => {});
    child.kill();
  }
}
const bad = summary.filter(r => r.results.some(x => x.status !== "ended"));
if (bad.length) { console.error(`FAIL: ${bad.length}/${summary.length} duels did not end normally`); process.exit(1); }
console.log(`PASS: ${summary.length} duels finished`);
