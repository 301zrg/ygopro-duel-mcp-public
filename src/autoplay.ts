// Entry B: play a whole duel by calling an OpenAI-compatible chat endpoint (the player's own key
// or a local model) for every decision. Also offers a random policy for regression runs.
// Usage: node dist/src/autoplay.js --deck <ydk> --env <environment dir> --port <n> [--host h] [--room r]
//          [--policy llm|random] [--endpoint http://127.0.0.1:11434/v1] [--model name] [--api-key-env VAR]
//          [--name "[AI] Player"] [--log file.jsonl]
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { CardLibrary, cardSheet } from "./cards.js";
import { isAnswerError } from "./decisions.js";
import { readYdk } from "./deck.js";
import { Session } from "./session.js";

type Prompt = {
  prompt_id: string; kind: string; hint?: string; answer: "one" | "some" | "order" | "card_code";
  min?: number; max?: number; cancel_id?: string; notes?: string[]; choices: { id: string; code?: number; [k: string]: unknown }[];
};

const SYSTEM = `You are playing Yu-Gi-Oh! (OCG, March 2011 card pool, Master Rule 2) against an opponent.
Each turn you get the board as JSON, recent events, and one prompt with choices.
Reply with JSON only: {"answer": [choice ids], "reason": "<one short sentence>"}.
Rules for "answer": prompt.answer "one" = exactly one id; "some" = between min and max ids; "order" = all ids in order;
"card_code" = one card code or exact card name. cancel_id, when present, may be given alone (e.g. "pass").
Card texts use the current wording, but every card works as it did in March 2011: errata issued after that do not apply (e.g. no later once-per-turn limits), and old rulings are used. The choices in a prompt are exactly what the engine allows; trust them over the text.
Play to win: summon strong monsters, destroy threats, attack when your monster survives, keep LP above zero.`;

export interface Policy { decide(state: ReturnType<Session["state"]>, cards: CardLibrary, error?: string): Promise<{ answer: string[]; reason?: string; usage?: unknown }>; }

export class RandomPolicy implements Policy {
  constructor(private random = Math.random) {}
  async decide(state: ReturnType<Session["state"]>) {
    const p = state.prompt as Prompt;
    const pick = <T>(l: T[]) => l[Math.floor(this.random() * l.length)];
    const ids = p.choices.map(c => c.id);
    switch (p.answer) {
      case "one": {
        const busy = p.choices.filter(c => !["end_turn", "end_phase", "main_2", "shuffle_hand"].includes(String(c.action)));
        return { answer: [busy.length && this.random() < 0.7 ? pick(busy).id : pick(ids)] };
      }
      case "some": {
        const n = (p.min ?? 1) + Math.floor(this.random() * ((p.max ?? 1) - (p.min ?? 1) + 1));
        return { answer: [...ids].sort(() => this.random() - 0.5).slice(0, n) };
      }
      case "order": return { answer: [...ids].sort(() => this.random() - 0.5) };
      default: return { answer: ["0"] };
    }
  }
}

export class ChatPolicy implements Policy {
  constructor(private endpoint: string, private model: string, private key?: string, private schema = true) {}

  private schemaFor(p: Prompt) {
    const ids = [...p.choices.map(c => c.id), ...(p.cancel_id ? [p.cancel_id] : [])];
    const items = p.answer === "card_code" || p.answer === "some" && p.kind === "remove_counters" ? { type: "string" } : { type: "string", enum: ids };
    const size = p.answer === "one" || p.answer === "card_code" ? { minItems: 1, maxItems: 1 }
      : p.answer === "order" ? { minItems: 1, maxItems: p.choices.length } : { minItems: 1, maxItems: Math.max(p.max ?? 1, 1) };
    return { type: "object", properties: { answer: { type: "array", items, ...size }, reason: { type: "string" } }, required: ["answer"] };
  }

  async decide(state: ReturnType<Session["state"]>, cards: CardLibrary, error?: string) {
    const p = state.prompt as Prompt;
    // Stateless calls: give the text of every card the choices name.
    const texts: Record<string, string> = {};
    for (const c of p.choices) if (c.code) { const d = cards.card(c.code); if (d) texts[d.name] = cardSheet(d).text; }
    const user = JSON.stringify({ events: state.events, board: state.board, prompt: p, card_texts: texts });
    const body: Record<string, unknown> = {
      model: this.model, temperature: 0.3, max_tokens: 200,
      messages: [{ role: "system", content: SYSTEM }, { role: "user", content: user },
        ...(error ? [{ role: "user", content: "That answer was rejected: " + error + ". Answer again." }] : [])],
    };
    if (this.schema) body.response_format = { type: "json_schema", json_schema: { name: "decision", strict: true, schema: this.schemaFor(p) } };
    const res = await fetch(this.endpoint.replace(/\/$/, "") + "/chat/completions", {
      method: "POST", headers: { "content-type": "application/json", ...(this.key ? { authorization: "Bearer " + this.key } : {}) },
      body: JSON.stringify(body), signal: AbortSignal.timeout(120000),
    });
    if (!res.ok) throw new Error(`model endpoint ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const json = await res.json() as { choices: { message: { content: string } }[]; usage?: unknown };
    const text = json.choices[0].message.content.replace(/^[\s\S]*?(\{)/, "$1");
    const parsed = JSON.parse(text.slice(0, text.lastIndexOf("}") + 1)) as { answer: unknown; reason?: string };
    const answer = (Array.isArray(parsed.answer) ? parsed.answer : [parsed.answer]).map(String);
    return { answer, reason: parsed.reason, usage: json.usage };
  }
}

/** A safe answer when the model keeps failing: cancel/pass if allowed, else the first legal pick. */
function fallback(p: Prompt): string[] {
  if (p.cancel_id) return [p.cancel_id];
  if (p.answer === "order") return p.choices.map(c => c.id);
  return p.choices.slice(0, Math.max(1, p.min ?? 1)).map(c => c.id);
}

export async function playDuel(session: Session, cards: CardLibrary, policy: Policy, log?: (row: object) => void) {
  const stats = { decisions: 0, fallbacks: 0, rejected: 0, host_retries: 0, ms: [] as number[] };
  let state = await session.wait(20000);
  for (;;) {
    if (["ended", "closed", "unsupported"].includes(state.status)) break;
    if (state.status !== "decision") { state = await session.wait(20000); continue; }
    const prompt = state.prompt as Prompt;
    const only = prompt.choices.length === 1 && prompt.answer === "one" && !prompt.cancel_id;
    if (only || prompt.kind === "side_deck") {
      // Nothing to decide; between games of a match the auto player keeps its deck.
      const r = await session.submit(prompt.prompt_id, only ? [prompt.choices[0].id] : ["keep"], 20000);
      state = r.next ?? await session.wait(20000);
      continue;
    }
    if ((prompt as { retry_of?: string }).retry_of) stats.host_retries++;
    const started = Date.now();
    let error: string | undefined, decision: Awaited<ReturnType<Policy["decide"]>> | undefined, next;
    for (let attempt = 0; attempt < 3 && !next; attempt++) {
      try {
        decision = attempt < 2 ? await policy.decide(state, cards, error) : { answer: fallback(prompt), reason: "fallback" };
        if (attempt === 2) stats.fallbacks++;
        next = await session.submit(prompt.prompt_id, decision.answer, 20000);
      } catch (e) {
        if (!isAnswerError(e) && !(e instanceof SyntaxError) && !/model endpoint/.test(String(e))) throw e;
        stats.rejected++;
        error = e instanceof Error ? e.message : String(e);
      }
    }
    const ms = Date.now() - started;
    stats.ms.push(ms);
    stats.decisions++;
    log?.({ kind: prompt.kind, hint: prompt.hint, choices: prompt.choices.length, answer: decision?.answer, reason: decision?.reason, ms, usage: decision?.usage, error });
    state = next!.next ?? await session.wait(20000);
  }
  const ms = [...stats.ms].sort((a, b) => a - b);
  return { status: state.status, result: state.result, reason: state.reason, ...stats, ms: undefined,
    median_ms: ms[ms.length >> 1] ?? 0, max_ms: ms.at(-1) ?? 0, total_s: Math.round(ms.reduce((a, b) => a + b, 0) / 1000) };
}

if (process.argv[1]?.endsWith("autoplay.js")) {
  const { values } = parseArgs({ options: {
    deck: { type: "string" }, env: { type: "string" }, lang: { type: "string", default: "zh-CN" }, cards: { type: "string" },
    port: { type: "string" }, host: { type: "string", default: "127.0.0.1" }, room: { type: "string", default: "" },
    policy: { type: "string", default: "llm" }, endpoint: { type: "string", default: "http://127.0.0.1:11434/v1" },
    model: { type: "string", default: "qwen3:8b" }, "api-key-env": { type: "string" }, "no-schema": { type: "boolean" },
    name: { type: "string", default: "[AI] Player" }, log: { type: "string" },
  } });
  if (!values.deck || !values.port) throw new Error("--deck and --port are required");
  let cdb = values.cards ?? (values.env ? join(values.env, values.lang!, "cards.cdb") : undefined);
  if (cdb && !existsSync(cdb)) throw new Error("card database not found: " + cdb);
  const cards = new CardLibrary(cdb);
  const policy = values.policy === "random" ? new RandomPolicy()
    : new ChatPolicy(values.endpoint!, values.model!, values["api-key-env"] ? process.env[values["api-key-env"]] : undefined, !values["no-schema"]);
  const session = new Session(readYdk(readFileSync(values.deck, "utf8")), cards);
  session.fullBoard = true;
  await session.join({ port: Number(values.port), host: values.host, room: values.room, name: values.name! });
  const log = values.log ? (row: object) => appendFileSync(values.log!, JSON.stringify(row) + "\n") : undefined;
  const summary = await playDuel(session, cards, policy, log);
  console.log(JSON.stringify(summary));
  session.close();
  cards.close();
}
