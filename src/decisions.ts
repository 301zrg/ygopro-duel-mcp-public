import { randomUUID } from "node:crypto";
import { fmt, type CardData, type CardLibrary } from "./cards.js";
import { ATTRIBUTES, LOCATION, MSG, RACES, positionName } from "./protocol/constants.js";
import { Reader } from "./protocol/reader.js";
import { CTOS } from "./room.js";
import type { DuelState } from "./state.js";

export const CTOS_RESPONSE = 1;

export interface Choice {
  id: string;
  action?: string;
  label?: string;
  card?: string;
  code?: number;
  ref?: string;
  effect?: string;
  [extra: string]: unknown;
}

/** How the answer is given: one id, a set of ids, every id in order, or a card code/name. */
export type AnswerShape = "one" | "some" | "order" | "card_code";

export interface Question {
  kind: string;
  packet: number;
  hint?: string;
  answer: AnswerShape;
  choices: Choice[];
  min?: number;
  max?: number;
  cancel_id?: string;
  notes?: string[];
  /** Validates the answer against the host's own rules and builds the response bytes. */
  encode(answer: string[]): Buffer;
  /** Answers without asking, when there is nothing to decide. */
  auto?: string[];
}

export class AnswerError extends Error {}

const int32 = (v: number) => { const b = Buffer.alloc(4); b.writeInt32LE(v); return b; };
const bytes = (v: number[]) => Buffer.from(v);

function one(answer: string[], q: { choices: { id: string }[]; cancel_id?: string }) {
  if (answer.length !== 1) throw new AnswerError("answer with exactly one choice id");
  if (q.cancel_id && answer[0] === q.cancel_id) return -1;
  const i = q.choices.findIndex(c => c.id === answer[0]);
  if (i < 0) throw new AnswerError(`unknown choice id ${answer[0]}`);
  return i;
}

function distinct(answer: string[], choices: { id: string }[]) {
  const idx = answer.map(id => {
    const i = choices.findIndex(c => c.id === id);
    if (i < 0) throw new AnswerError(`unknown choice id ${id}`);
    return i;
  });
  if (new Set(idx).size !== idx.length) throw new AnswerError("each choice may be picked once");
  return idx;
}

export function lobbyQuestion(kind: "turn" | "hand"): Question {
  const actions = kind === "hand" ? ["scissors", "rock", "paper"] : ["go_first", "go_second"];
  const choices = actions.map(action => ({ id: action, action }));
  return {
    kind: kind === "hand" ? "rock_paper_scissors" : "choose_turn_order", packet: kind === "hand" ? CTOS.handResult : CTOS.turnResult,
    answer: "one", choices,
    encode(answer) { const i = one(answer, { choices }); return Buffer.from([kind === "hand" ? i + 1 : 1 - i]); },
  };
}

export interface Ctx { state: DuelState; cards: CardLibrary; self: number; hint?: string; timing?: string;
  /** "default" skips specount=0 chain prompts; "off" skips all optional chain prompts; "all" asks every non-empty chain prompt. */
  chainMode?: "all" | "default" | "off" | "chain_only" }

/** Packet number of questions the tool answers itself; nothing is sent to the host. */
export const LOCAL_PACKET = -1;

/** Asked at the start of every turn: whether to see every chance to chain this turn. */
export function chainModeQuestion(turn: number, yours: boolean): Question {
  const choices = [
    { id: "all", label: "Full timing: ask me at every chance to chain this turn" },
    { id: "default", label: "Default timing: ask me only when one of my cards fits the current timing (or a chain or attack is in progress); pass the rest automatically" },
  ];
  return {
    kind: "chain_mode", packet: LOCAL_PACKET, answer: "one", choices,
    hint: `Turn ${turn} begins (${yours ? "your" : "your opponent's"} turn). Choose how chain prompts work this turn.`,
    notes: ["Full timing hides information but costs many decisions. With default timing an opponent may guess you hold a response whenever you take time to answer."],
    encode(answer) { return Buffer.from([one(answer, { choices }) === 0 ? 1 : 0]); },
  };
}

function cardChoice(ctx: Ctx, id: string, code: number, p: { controller: number; location: number; sequence: number; sub?: number }, extra: Partial<Choice> = {}): Choice {
  const { state, cards, self } = ctx;
  const card = state.get(p.controller, p.location, p.sequence, p.location & LOCATION.OVERLAY ? p.sub ?? 0 : 0);
  const revealed = p.controller !== self && p.location === LOCATION.HAND ? card?.confirmedCode : undefined;
  const known = code || revealed || (card ? state.visibleCode(card) : 0);
  const c: Choice = { id, ...extra };
  c.card = known ? cards.name(known) ?? "#" + known : "(hidden)";
  if (known) c.code = known;
  c.ref = card ? state.ref(card) : state.refOf(p);
  if (p.controller !== self) c.owner = "opponent";
  if (card && p.location === LOCATION.MZONE && known) {
    const v = state.cardView(card);
    for (const k of ["position", "atk", "def", "level", "rank"]) if (v[k] !== undefined) c[k] = v[k];
  }
  return c;
}

function sumParams(param: number): [number, number] {
  let o1 = param & 0xffff, o2 = (param >>> 16) & 0xffff;
  if (o2 & 0x8000) { o1 = param & 0x7fffffff; o2 = 0; }
  return [o1, o2];
}

function sumCheck(params: number[], index: number, acc: number, opmin: number): boolean {
  if (acc === 0 || index === params.length) return false;
  const [o1, o2] = sumParams(params[index]);
  if (index === params.length - 1) return (acc === o1 && acc + opmin > o1) || (!!o2 && acc === o2 && acc + opmin > o2);
  return (acc > o1 && sumCheck(params, index + 1, acc - o1, Math.min(o1, opmin)))
    || (o2 > 0 && acc > o2 && sumCheck(params, index + 1, acc - o2, Math.min(o2, opmin)));
}

function isSetcode(setcode: bigint, value: number) {
  const type = value & 0xfff, sub = value & 0xf000;
  for (let s = setcode; s; s >>= 16n) {
    const part = Number(s & 0xffffn);
    if ((part & 0xfff) === type && (part & 0xf000 & sub) === sub) return true;
  }
  return false;
}

/** ocgcore is_declarable() for MSG_ANNOUNCE_CARD opcode filters. */
export function declarable(c: CardData, ops: number[]) {
  if (c.alias) return false;
  const stack: number[] = [];
  const bin = (f: (a: number, b: number) => number) => { if (stack.length >= 2) { const b = stack.pop()!, a = stack.pop()!; stack.push(f(a, b)); } };
  const un = (f: (a: number) => number) => { if (stack.length >= 1) stack.push(f(stack.pop()!)); };
  for (const op of ops) {
    switch (op) {
      case 0x40000000: bin((a, b) => a + b); break;
      case 0x40000001: bin((a, b) => a - b); break;
      case 0x40000002: bin((a, b) => a * b); break;
      case 0x40000003: bin((a, b) => b ? Math.trunc(a / b) : 0); break;
      case 0x40000004: bin((a, b) => +(!!a && !!b)); break;
      case 0x40000005: bin((a, b) => +(!!a || !!b)); break;
      case 0x40000006: un(a => -a); break;
      case 0x40000007: un(a => +!a); break;
      case 0x40000100: un(a => +(c.code === a)); break;
      case 0x40000101: un(a => +isSetcode(c.setcode, a)); break;
      case 0x40000102: un(a => c.type & a); break;
      case 0x40000103: un(a => c.race & a); break;
      case 0x40000104: un(a => c.attribute & a); break;
      default: stack.push(op | 0);
    }
  }
  return stack.length === 1 && stack[0] !== 0 && !(c.type & 0x4000);
}

/** Converts one 706 decision message into a seat-visible question with answer encoding. */
export function coreQuestion(data: Buffer, ctx: Ctx): Question | undefined {
  const msg = data[0];
  if (msg === MSG.SELECT_SUM) return selectSum(data, ctx);
  const r = new Reader(data, 1);
  const { cards, self, state } = ctx;
  const player = r.u8();
  if (player !== self) throw new Error("question addressed to another controller");
  const desc = (d: number) => cards.describe(d);
  switch (msg) {
    case MSG.SELECT_IDLECMD: case MSG.SELECT_BATTLECMD: {
      const choices: Choice[] = [];
      const values: number[] = [];
      const push = (c: Choice, v: number) => { choices.push({ ...c, id: String(choices.length) }); values.push(v); };
      const groups = msg === MSG.SELECT_IDLECMD
        ? [["normal_summon", 7], ["special_summon", 7], ["change_position", 7], ["set_monster", 7], ["set_spell_trap", 7], ["activate", 11]] as const
        : [["activate", 11], ["attack", 8]] as const;
      const seenExtraSummon = new Set<number>();
      groups.forEach(([action, width], command) => {
        const count = r.u8();
        for (let i = 0; i < count; i++) {
          const code = r.u32() & 0x7fffffff;
          const p = { controller: r.u8(), location: r.u8(), sequence: r.u8() };
          const extra: Partial<Choice> = { action };
          if (width === 11) { const d = r.u32(); extra.effect = desc(d) ?? (d ? "effect " + d : "activate"); }
          if (width === 8 && r.u8()) extra.direct_attack = true;
          if (action === "special_summon" && p.location === LOCATION.EXTRA && code) {
            if (seenExtraSummon.has(code)) continue;
            seenExtraSummon.add(code);
          }
          push(cardChoice(ctx, "", code, p, extra), (i << 16) | command);
        }
      });
      const tail = msg === MSG.SELECT_IDLECMD ? ["battle_phase", "end_turn", "shuffle_hand"] : ["main_2", "end_phase"];
      // shuffle_hand is read but not offered: in the client it is a human aid against idle kicks, useless to a model and easy to misclick.
      tail.forEach((action, i) => { if (r.u8() && action !== "shuffle_hand") push({ id: "", action }, msg === MSG.SELECT_IDLECMD ? 6 + i : 2 + i); });
      r.end();
      if (!choices.length) throw new Error("empty command prompt");
      return { kind: msg === MSG.SELECT_IDLECMD ? "main_phase" : "battle_phase", packet: CTOS_RESPONSE, answer: "one", choices,
        hint: msg === MSG.SELECT_IDLECMD ? "Choose your next action in the Main Phase." : "Choose your next action in the Battle Phase.",
        encode: a => int32(values[one(a, { choices })]) };
    }
    case MSG.SELECT_EFFECTYN: case MSG.SELECT_YESNO: {
      let text: string | undefined, card: Choice | undefined;
      if (msg === MSG.SELECT_EFFECTYN) {
        const code = r.u32(), p = r.place(), d = r.u32();
        card = cardChoice(ctx, "card", code, p);
        const where = { 1: "Deck", 2: "hand", 4: "Monster Zone", 8: "Spell & Trap Zone", 16: "GY", 32: "banished", 64: "Extra Deck" }[p.location] ?? "field";
        const template = cards.sys(d || 200);
        if (!d || d === 221) text = [ctx.timing, template ? fmt(template, where, card.card ?? "") : `Activate the effect of ${card.card}?`, d === 221 ? cards.sys(223) : undefined].filter(Boolean).join(" ");
        else text = fmt(desc(d) ?? "effect " + d, card.card ?? "");
      } else text = desc(r.u32());
      r.end();
      const choices = [{ id: "yes" }, { id: "no" }];
      return { kind: msg === MSG.SELECT_EFFECTYN ? "activate_effect" : "yes_no", packet: CTOS_RESPONSE, answer: "one", choices,
        hint: (text ?? "Yes or no?") + (card ? ` [${card.card} ${card.ref}]` : ""),
        encode: a => int32(one(a, { choices }) === 0 ? 1 : 0) };
    }
    case MSG.SELECT_OPTION: {
      const count = r.u8();
      const choices = Array.from({ length: count }, (_, i) => { const d = r.u32(); return { id: String(i), label: desc(d) ?? "option " + d }; });
      r.end();
      return { kind: "option", packet: CTOS_RESPONSE, answer: "one", choices, hint: ctx.hint ?? "Choose an option.",
        encode: a => int32(one(a, { choices })) };
    }
    case MSG.SELECT_CARD: case MSG.SELECT_TRIBUTE: {
      const cancelable = r.u8(), min = r.u8(), max = r.u8(), count = r.u8();
      const release: number[] = [];
      const choices = Array.from({ length: count }, (_, i) => {
        const code = r.u32();
        const p = { controller: r.u8(), location: r.u8(), sequence: r.u8(), sub: r.u8() };
        if (msg === MSG.SELECT_TRIBUTE) release.push(p.sub);
        const c = cardChoice(ctx, String(i), code, p);
        if (msg === MSG.SELECT_TRIBUTE && p.sub > 1) c.counts_as = p.sub;
        return c;
      });
      r.end();
      const q: Question = { kind: msg === MSG.SELECT_CARD ? "select_cards" : "select_tribute", packet: CTOS_RESPONSE, answer: "some",
        choices, min, max, hint: ctx.hint ?? (msg === MSG.SELECT_TRIBUTE ? "Choose monsters to Tribute." : "Choose cards."),
        cancel_id: cancelable ? "cancel" : undefined,
        encode(a) {
          if (a.length === 1 && a[0] === "cancel" && cancelable) return int32(-1);
          const idx = distinct(a, choices);
          if (msg === MSG.SELECT_TRIBUTE) {
            const total = idx.reduce((s, i) => s + release[i], 0);
            if (idx.length > max || total < min) throw new AnswerError(`Tribute worth ${min}-${max} monsters; this picks ${total}`);
          } else if (idx.length < min || idx.length > max) throw new AnswerError(`choose between ${min} and ${max} cards`);
          return bytes([idx.length, ...idx]);
        } };
      if (msg === MSG.SELECT_TRIBUTE) q.notes = ["min/max count Tribute value; a monster with counts_as=2 is worth two."];
      return q;
    }
    case MSG.SELECT_UNSELECT_CARD: {
      const finishable = r.u8(), cancelable = r.u8(), min = r.u8(), max = r.u8();
      const choices: Choice[] = [];
      for (const selected of [false, true]) {
        const count = r.u8();
        for (let i = 0; i < count; i++) {
          const code = r.u32();
          const p = { controller: r.u8(), location: r.u8(), sequence: r.u8(), sub: r.u8() };
          choices.push(cardChoice(ctx, String(choices.length), code, p, { action: selected ? "unselect" : "select" }));
        }
      }
      r.end();
      const stop = finishable ? "finish" : cancelable ? "cancel" : undefined;
      return { kind: "select_cards_one_by_one", packet: CTOS_RESPONSE, answer: "one", choices, min, max, cancel_id: stop,
        hint: (ctx.hint ?? "Choose cards one at a time.") + ` (${min}-${max} in total)`,
        notes: ["Each answer adds or removes one card; the host asks again until the selection is complete."],
        encode(a) { const i = one(a, { choices, cancel_id: stop }); return i < 0 ? int32(-1) : bytes([1, i]); } };
    }
    case MSG.SELECT_CHAIN: {
      const count = r.u8(), specount = r.u8(); r.u32(); r.u32();
      const choices: Choice[] = [];
      let forced = false;
      for (let i = 0; i < count; i++) {
        r.u8();
        const must = r.u8() !== 0;
        forced ||= must;
        const code = r.u32();
        const p = r.place();
        const d = r.u32();
        choices.push(cardChoice(ctx, String(i), code, p, { action: "chain", effect: desc(d) ?? (d ? "effect " + d : "activate"), ...(must ? { forced: true } : {}) }));
      }
      r.end();
      const cancel = forced ? undefined : "pass";
      const q: Question = { kind: "chain", packet: CTOS_RESPONSE, answer: "one", choices, cancel_id: cancel,
        hint: [ctx.timing, ctx.hint ?? (forced ? "A mandatory effect must be put on the chain." : "Respond with a chain, or pass.")].filter(Boolean).join(" "),
        encode: a => int32(one(a, { choices, cancel_id: cancel })) };
      // 0x7f marks a choice among triggers, which is always asked unless chainMode is "off" (non-forced).
      const skip = ctx.chainMode === "off"
        || (ctx.chainMode === "default" && specount === 0)
        || (ctx.chainMode === "chain_only" && specount !== 0x7f && !state.chain.length);
      if (!count || (!forced && skip)) q.auto = ["pass"];
      return q;
    }
    case MSG.SELECT_PLACE: case MSG.SELECT_DISFIELD: {
      const count = Math.max(1, r.u8());
      const flag = r.u32();
      r.end();
      const choices: Choice[] = [];
      const places: [number, number, number][] = [];
      for (const [mine, base] of [[true, 0], [false, 16]] as const) {
        for (let s = 0; s < 16; s++) {
          if (flag & (1 << (base + s))) continue;
          const location = s < 8 ? LOCATION.MZONE : LOCATION.SZONE, sequence = s & 7;
          if (location === LOCATION.MZONE && sequence > 4) continue;
          const p = { controller: mine ? self : 1 - self, location, sequence };
          const occupant = state.get(p.controller, location, sequence);
          const c: Choice = { id: state.refOf(p), label: `${mine ? "your" : "opponent's"} ${location === LOCATION.MZONE ? "Monster" : sequence === 5 ? "Field" : "Spell & Trap"} Zone ${sequence + 1}` };
          if (occupant) c.occupied_by = state.cardView(occupant).name;
          choices.push(c);
          places.push([p.controller, location, sequence]);
        }
      }
      return { kind: msg === MSG.SELECT_PLACE ? "select_zone" : "select_disabled_zone", packet: CTOS_RESPONSE, answer: "some",
        choices, min: count, max: count, hint: ctx.hint ?? `Choose ${count} zone(s).`,
        encode(a) {
          const idx = distinct(a, choices);
          if (idx.length !== count) throw new AnswerError(`choose exactly ${count} zone(s)`);
          return bytes(idx.flatMap(i => places[i]));
        } };
    }
    case MSG.SELECT_POSITION: {
      const code = r.u32(), positions = r.u8();
      r.end();
      const options = [1, 2, 4, 8].filter(p => positions & p).map(p => ({ id: positionName(p)!, value: p }));
      const choices = options.map(o => ({ id: o.id }));
      return { kind: "select_position", packet: CTOS_RESPONSE, answer: "one", choices,
        hint: `Choose the battle position for ${cards.name(code) ?? "#" + code}.`,
        encode: a => int32(options[one(a, { choices })].value) };
    }
    case MSG.SELECT_COUNTER: {
      const type = r.u16(), total = r.u16(), count = r.u8();
      const have: number[] = [];
      const choices = Array.from({ length: count }, (_, i) => {
        const code = r.u32();
        const p = { controller: r.u8(), location: r.u8(), sequence: r.u8() };
        const n = r.u16();
        have.push(n);
        return cardChoice(ctx, String(i), code, p, { counters: n });
      });
      r.end();
      return { kind: "remove_counters", packet: CTOS_RESPONSE, answer: "some", choices, min: total, max: total,
        hint: `Remove ${total} ${cards.counterName(type) ?? "counter"}(s). List a card id once per counter removed from it.`,
        encode(a) {
          const take = Array(count).fill(0);
          for (const id of a) { const i = choices.findIndex(c => c.id === id); if (i < 0) throw new AnswerError("unknown choice id " + id); take[i]++; }
          if (a.length !== total || take.some((n, i) => n > have[i])) throw new AnswerError(`remove exactly ${total}, no more than each card has`);
          const b = Buffer.alloc(2 * count); take.forEach((n, i) => b.writeUInt16LE(n, 2 * i)); return b;
        } };
    }
    case MSG.SORT_CARD: {
      const count = r.u8();
      const choices = Array.from({ length: count }, (_, i) => {
        const code = r.u32();
        const p = { controller: r.u8(), location: r.u8(), sequence: r.u8() };
        return cardChoice(ctx, String(i), code, p);
      });
      r.end();
      return { kind: "sort_cards", packet: CTOS_RESPONSE, answer: "order", choices, cancel_id: "default",
        hint: ctx.hint ?? "Put these cards in order; the first id goes first.",
        encode(a) {
          if (a.length === 1 && a[0] === "default") return bytes([0xff]);
          const idx = distinct(a, choices);
          if (idx.length !== count) throw new AnswerError("list every card id exactly once");
          const order = Array(count).fill(0); idx.forEach((card, rank) => order[card] = rank);
          return bytes(order);
        } };
    }
    case MSG.ANNOUNCE_RACE: case MSG.ANNOUNCE_ATTRIB: {
      const count = r.u8(), available = r.u32();
      r.end();
      const names = msg === MSG.ANNOUNCE_RACE ? RACES : ATTRIBUTES;
      const options = names.map((n, i) => ({ id: n, bit: 1 << i })).filter(c => available & c.bit);
      const choices = options.map(o => ({ id: o.id }));
      return { kind: msg === MSG.ANNOUNCE_RACE ? "declare_type" : "declare_attribute", packet: CTOS_RESPONSE, answer: "some",
        choices, min: count, max: count, hint: ctx.hint ?? `Declare ${count} ${msg === MSG.ANNOUNCE_RACE ? "monster type(s)" : "attribute(s)"}.`,
        encode(a) {
          const idx = distinct(a, choices);
          if (idx.length !== count) throw new AnswerError(`declare exactly ${count}`);
          return int32(idx.reduce((m, i) => m | options[i].bit, 0));
        } };
    }
    case MSG.ANNOUNCE_CARD: {
      const count = r.u8();
      const ops = Array.from({ length: count }, () => r.u32());
      r.end();
      return { kind: "declare_card", packet: CTOS_RESPONSE, answer: "card_code", choices: [],
        hint: ctx.hint ?? "Declare a card name.", notes: ["Answer with one card code or the exact card name. card_text looks cards up."],
        encode(a) {
          if (a.length !== 1) throw new AnswerError("answer with one card code or exact name");
          const c = cards.find(a[0]);
          if (!c) throw new AnswerError(`no card named or numbered ${a[0]}`);
          if (!declarable(c, ops)) throw new AnswerError(`${c.name} cannot be declared here`);
          return int32(c.code);
        } };
    }
    case MSG.ANNOUNCE_NUMBER: {
      const count = r.u8();
      const choices = Array.from({ length: count }, () => ({ id: String(r.u32()) }));
      r.end();
      return { kind: "declare_number", packet: CTOS_RESPONSE, answer: "one", choices,
        hint: ctx.hint ?? "Declare a number.", encode: a => int32(one(a, { choices })) };
    }
    case MSG.ROCK_PAPER_SCISSORS: {
      r.end();
      const choices = ["scissors", "rock", "paper"].map(id => ({ id }));
      return { kind: "rock_paper_scissors", packet: CTOS_RESPONSE, answer: "one", choices, hint: "Rock, paper, scissors.",
        encode: a => int32(one(a, { choices }) + 1) };
    }
  }
  return undefined;
}

function selectSum(data: Buffer, ctx: Ctx): Question {
  const r = new Reader(data, 1);
  const greater = r.u8() === 1;
  if (r.u8() !== ctx.self) throw new Error("question addressed to another controller");
  const acc = r.u32(), min = r.u8(), max = r.u8();
  const read = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => {
    const code = r.u32();
    const p = { controller: r.u8(), location: r.u8(), sequence: r.u8() };
    const param = r.u32();
    const [o1, o2] = sumParams(param);
    return { param, choice: cardChoice(ctx, prefix + i, code, p, { value: o2 ? [o1, o2] : o1 }) };
  });
  const must = read(r.u8(), "must");
  const opt = read(r.u8(), "");
  r.end();
  const choices = opt.map(o => o.choice);
  return { kind: "select_sum", packet: CTOS_RESPONSE, answer: "some", choices, min, max,
    hint: (ctx.hint ?? "Choose cards") + ` whose values ${greater ? "reach at least" : "add up to exactly"} ${acc}.`,
    notes: [
      ...(must.length ? [`Already included: ${must.map(m => `${m.choice.card} (value ${JSON.stringify(m.choice.value)})`).join(", ")}.`] : []),
      "A card with two values may count as either.",
    ],
    encode(a) {
      const idx = distinct(a, choices);
      const params = [...must.map(m => m.param), ...idx.map(i => opt[i].param)];
      if (!greater) {
        if (idx.length < min || idx.length > max) throw new AnswerError(`choose between ${min} and ${max} cards`);
        if (!sumCheck(params, 0, acc, 0xffff)) throw new AnswerError(`values must add up to exactly ${acc}`);
      } else {
        let sum = 0, mx = 0, mn = 0x7fffffff;
        for (const p of params) {
          const [o1, o2] = sumParams(p);
          const ms = o2 && o2 < o1 ? o2 : o1;
          sum += ms; mx += Math.max(o1, o2); mn = Math.min(mn, ms);
        }
        if (mx < acc || sum - mn >= acc) throw new AnswerError(`values must reach ${acc} with no card to spare`);
      }
      return bytes([must.length + idx.length, ...must.map((_, i) => i), ...idx]);
    } };
}

/** Pick only a provably unique semantic answer; optional zone placement is a client preference. */
export function automaticAnswer(q: Question, autoPlace = true, allowCancelableSingle = false): string[] | undefined {
  if (q.auto) return q.auto; // existing chain timing policy
  if (q.cancel_id) {
    if (allowCancelableSingle && q.kind === "select_cards" && q.cancel_id === "cancel"
      && q.min === 1 && q.max === 1 && q.choices.length === 1) {
      const candidate = [q.choices[0].id];
      try { q.encode(candidate); return candidate; } catch (e) { if (isAnswerError(e)) return undefined; throw e; }
    }
    return undefined;
  }
  const ids = q.choices.map(c => c.id);
  let answer: string[] | undefined;
  if (q.answer === "one" && ids.length === 1) answer = ids;
  else if (q.answer === "some") {
    if (["select_cards", "select_zone", "select_disabled_zone", "declare_type", "declare_attribute"].includes(q.kind)
      && q.min === q.max && (q.min === ids.length || q.max === 0)) answer = q.max === 0 ? [] : ids;
    else if (q.kind === "remove_counters") {
      const counts = q.choices.map(c => Number(c.counters));
      if (counts.every(n => Number.isInteger(n) && n >= 0)) {
        if (q.min === counts.reduce((a, b) => a + b, 0)) answer = ids.flatMap((id, i) => Array(counts[i]).fill(id));
        else if (ids.length === 1 && q.min !== undefined) answer = Array(q.min).fill(ids[0]);
      }
    } else if (["select_sum", "select_tribute"].includes(q.kind) && ids.length <= 12) {
      // Enumerate small unordered selections using the existing engine-response validator.
      // Do not guess when there are multiple legal sets or the search would be expensive.
      for (let mask = 0; mask < (1 << ids.length); mask++) {
        const candidate = ids.filter((_, i) => mask & (1 << i));
        try { q.encode(candidate); } catch (e) { if (isAnswerError(e)) continue; throw e; }
        if (answer !== undefined) return undefined;
        answer = candidate;
      }
    }
    if (answer === undefined && autoPlace && q.kind === "select_zone" && q.min === 1 && q.max === 1
      && ids.length > 0 && q.choices.every(c => !c.occupied_by)
      && (ids.every(id => /^me:mzone:[0-4]$/.test(id)) || ids.every(id => /^me:szone:[0-4]$/.test(id)))) {
      // Ordinary single-card placement on our field: prefer the centre, then nearby zones.
      // Opponent zones, mixed zones, field spells with special choices, and zone disabling stay manual.
      answer = [ids.slice().sort((a, b) => Math.abs(Number(a.slice(-1)) - 2) - Math.abs(Number(b.slice(-1)) - 2))[0]];
    }
  }
  if (answer !== undefined) {
    try { q.encode(answer); } catch (e) { if (isAnswerError(e)) return undefined; throw e; }
  }
  return answer;
}

type Receipt = { prompt_id: string; answer: string[]; status: "pending" | "sent" | "unknown" | "rejected_by_host" };
type Writer = (packet: number, bytes: Buffer) => Promise<void>;

export class Decisions {
  private prefix = randomUUID().slice(0, 8);
  private serial = 0;
  private current?: { id: string; question: Question; retryOf?: string };
  private previous?: { receipt: Receipt; question: Question };
  private receipts = new Map<string, Receipt>();
  private invalidated = new Set<string>();

  wasInvalidated(id: string) { return this.invalidated.has(id); }

  view() {
    if (!this.current || this.current.question.auto) return undefined;
    const { id, retryOf, question: q } = this.current;
    return { prompt_id: id, ...(retryOf ? { retry_of: retryOf } : {}), kind: q.kind, hint: q.hint, answer: q.answer,
      ...(q.min !== undefined ? { min: q.min, max: q.max } : {}), ...(q.cancel_id ? { cancel_id: q.cancel_id } : {}),
      ...(q.notes ? { notes: q.notes } : {}), choices: q.choices };
  }

  get question() { return this.current?.question; }

  open(question: Question, retryOf?: string) {
    this.invalidate();
    this.current = { id: this.prefix + "-" + ++this.serial, question, retryOf };
    return { ...this.view(), prompt_id: this.current.id };
  }

  invalidate() {
    if (this.current && !this.current.question.auto) this.invalidated.add(this.current.id);
    this.current = this.previous = undefined;
  }

  disconnected() {
    if (this.previous && ["pending", "sent"].includes(this.previous.receipt.status)) this.previous.receipt.status = "unknown";
    this.invalidate();
  }

  retry() {
    if (!this.previous) throw new Error("unmatched host retry");
    const { receipt, question } = this.previous;
    receipt.status = "rejected_by_host";
    return this.open(question.auto ? { ...question, auto: undefined } : question, receipt.prompt_id);
  }

  async submit(promptId: string, answer: string[], write: Writer): Promise<Receipt> {
    const prior = this.receipts.get(promptId);
    if (prior) {
      if (JSON.stringify(prior.answer) !== JSON.stringify(answer)) throw new Error("different answer for the same prompt");
      return { ...prior };
    }
    if (!this.current || this.current.id !== promptId) throw new Error("stale or foreign prompt");
    const { question } = this.current;
    const payload = question.encode(answer);
    const receipt: Receipt = { prompt_id: promptId, answer, status: "pending" };
    this.receipts.set(promptId, receipt);
    this.current = undefined;
    this.previous = { receipt, question };
    try {
      await write(question.packet, payload);
      if (receipt.status === "pending") receipt.status = "sent";
    } catch {
      if (receipt.status === "pending") receipt.status = "unknown";
    }
    return { ...receipt };
  }
}

export function isAnswerError(e: unknown) { return e instanceof AnswerError; }

/**
 * Side decking between games of a match. The answer lists one-for-one swaps "out>in" by card code;
 * an empty answer or "keep" submits the deck unchanged. The host checks the same multiset rule.
 */
export function sideQuestion(current: import("./room.js").Deck, cards: CardLibrary, onPropose: (deck: import("./room.js").Deck) => void): Question {
  const EXTRA = 0x40 | 0x2000 | 0x800000 | 0x4000000;
  const choices: Choice[] = [];
  for (const zone of ["main", "extra", "side"] as const) {
    const counts = new Map<number, number>();
    for (const code of current[zone]) counts.set(code, (counts.get(code) ?? 0) + 1);
    for (const [code, count] of counts) choices.push({ id: String(code), card: cards.name(code) ?? "#" + code, code, zone, count });
  }
  return { kind: "side_deck", packet: 2, answer: "some", choices, min: 0, max: 15, cancel_id: "keep",
    hint: "Side Deck before the next game. Swap cards one for one between your Main/Extra Deck and Side Deck, or keep the deck.",
    notes: ["Answer with swaps written \"<out code>><in code>\", e.g. [\"29401950>5318639\"]; repeat a swap for more copies. Extra Deck cards swap only with Fusion/Synchro/Xyz cards from the Side Deck."],
    encode(answer) {
      const deck = { main: [...current.main], extra: [...current.extra], side: [...current.side] };
      if (!(answer.length === 0 || (answer.length === 1 && answer[0] === "keep"))) {
        for (const swap of answer) {
          const m = /^(\d+)>(\d+)$/.exec(swap.trim());
          if (!m) throw new AnswerError(`write each swap as "<out code>><in code>", not ${swap}`);
          const out = Number(m[1]), inn = Number(m[2]);
          const isExtra = ((cards.card(out)?.type ?? 0) & EXTRA) !== 0;
          const from = isExtra ? deck.extra : deck.main;
          const i = from.indexOf(out), j = deck.side.indexOf(inn);
          if (i < 0) throw new AnswerError(`${cards.name(out) ?? out} is not (or no longer) in your ${isExtra ? "Extra" : "Main"} Deck`);
          if (j < 0) throw new AnswerError(`${cards.name(inn) ?? inn} is not (or no longer) in your Side Deck`);
          if ((((cards.card(inn)?.type ?? 0) & EXTRA) !== 0) !== isExtra) throw new AnswerError(`${cards.name(inn) ?? inn} cannot replace ${cards.name(out) ?? out}: Extra Deck cards swap with Extra Deck cards`);
          from[i] = inn; deck.side[j] = out;
        }
      }
      onPropose(deck);
      const all = [...deck.main, ...deck.extra, ...deck.side];
      const b = Buffer.alloc(8 + 4 * all.length);
      b.writeUInt32LE(deck.main.length + deck.extra.length); b.writeUInt32LE(deck.side.length, 4);
      all.forEach((c, k) => b.writeUInt32LE(c, 8 + 4 * k));
      return b;
    } };
}
