import { createConnection, type Socket } from "node:net";
import { CardLibrary, cardSheet } from "./cards.js";
import { automaticAnswer, Decisions, LOCAL_PACKET, chainModeQuestion, coreQuestion, lobbyQuestion, sideQuestion } from "./decisions.js";
import { MSG } from "./protocol/constants.js";
import { CTOS, STOC, RoomSeat, encodeDeck, joinRequest, playerInfo, type Deck } from "./room.js";
import { DuelState } from "./state.js";
import { FrameReader, frame } from "./wire.js";

const QUESTIONS = new Set<number>([MSG.SELECT_BATTLECMD, MSG.SELECT_IDLECMD, MSG.SELECT_EFFECTYN, MSG.SELECT_YESNO,
  MSG.SELECT_OPTION, MSG.SELECT_CARD, MSG.SELECT_CHAIN, MSG.SELECT_PLACE, MSG.SELECT_POSITION, MSG.SELECT_TRIBUTE,
  MSG.SELECT_COUNTER, MSG.SELECT_SUM, MSG.SELECT_DISFIELD, MSG.SORT_CARD, MSG.SELECT_UNSELECT_CARD,
  MSG.ROCK_PAPER_SCISSORS, MSG.ANNOUNCE_RACE, MSG.ANNOUNCE_ATTRIB, MSG.ANNOUNCE_CARD, MSG.ANNOUNCE_NUMBER]);
const MAX_EVENTS = 80;

export interface JoinOptions { port: number; name: string; host?: string; room?: string; }
export type ChainOverrideMode = "default" | "all_this_turn" | "chain_only_this_turn" | "off_until_battle" | "off_until_end" | "off_this_turn";
interface ChainOverride { mode: "all" | "off" | "chain_only"; until: "turn" | "battle" | "end"; targetTurn: number; }
const BATTLE_OR_END = new Set(["battle_start", "battle_step", "damage", "damage_calculation", "battle", "end"]);

export class Session {
  private socket?: Socket;
  private reader = new FrameReader();
  private seat = new RoomSeat();
  private decisions = new Decisions();
  private listeners = new Set<() => void>();
  private status: "waiting" | "unsupported" | "ended" | "closed" = "waiting";
  private reason?: string;
  private deckSent = false;
  private clock: { seconds: number; observed_at: string } | null = null;
  private hostInfo?: { banlist: number; master_rule: number; mode: number; time_limit_sec: number };
  readonly duel: DuelState;
  private eventCursor = 0;
  private seenCodes = new Set<number>();
  private lastView?: Record<string, unknown>;
  /** "ask" asks the model at each new turn; otherwise a fixed chain-prompt mode. */
  chainSetting: "ask" | "all" | "default" = "ask";
  /** Random pause before automatic answers, in ms; [0, 0] answers at once. */
  autoDelayMs: [number, number] = [300, 700];
  private chainMode: "all" | "default" = "all";
  private chainOverride?: ChainOverride;
  private askChainMode = false;
  private held?: Buffer;
  /** Disable ordinary zone auto-placement to make positional choices manually. */
  autoPlace = true;
  private automaticActions: { kind: string; hint?: string; answer: string[]; choices: import("./decisions.js").Choice[] }[] = [];
  /** Give the whole board every time (stateless callers such as auto-play); otherwise only what changed. */
  fullBoard = false;
  /** Compact MCP output: strip redundant codes/hints and omit unchanged match data. */
  compact = false;
  private wantFull = false;
  private lastMatchKey?: string;
  private followUp?: "single" | "chaos_pair" | "chaos_partner";
  decisionsMade = 0;

  /** Set when board tracking failed; prompts still come straight from the host. */
  private boardWarning?: string;
  /** The deck used in the current game; changes only when the host accepts a side deck. */
  private current: Deck;
  private proposed?: Deck;
  private score = { games: 0, wins: 0, losses: 0, draws: 0 };

  get currentDeck(): Deck { return this.current; }

  constructor(private deck: Deck, private cards: CardLibrary, private cardText: "first" | "never" = "first", private strict = false) {
    this.duel = new DuelState(cards);
    this.current = deck;
  }

  async join({ port, name, host = "127.0.0.1", room = "" }: JoinOptions, signal?: AbortSignal) {
    if (this.socket || this.status !== "waiting") throw new Error("seat already used");
    const player = playerInfo(name);
    const socket = this.socket = createConnection({ host, port });
    socket.setNoDelay(true);
    socket.on("connect", () => {
      this.send(CTOS.playerInfo, player);
      this.send(CTOS.join, joinRequest(0x1362, room));
    });
    socket.on("data", bytes => {
      try {
        for (const packet of this.reader.push(bytes)) this.receive(packet.type, packet.data);
      } catch (error) { this.close(error instanceof Error ? error.message : String(error)); }
    });
    socket.on("error", e => this.close(e.message));
    socket.on("end", () => {
      try { this.reader.finish(); } catch (e) { this.close(String(e)); }
    });
    socket.on("close", () => this.close("host disconnected"));
    try {
      await this.until(() => this.seat.seat !== undefined || this.status === "closed", 8000, signal);
      if (this.seat.seat === undefined || (this.status as string) === "closed") throw new Error(this.reason ?? "room join timed out");
      return this.state();
    } catch (e) { this.close(String(e)); throw e; }
  }

  private write = (type: number, data: Buffer): Promise<void> => {
    if (type === LOCAL_PACKET) {
      // The chain-mode answer: apply it, then show the engine question that was held back.
      this.chainMode = data[0] ? "all" : "default";
      const held = this.held;
      this.held = undefined;
      if (held) queueMicrotask(() => { try { this.openCore(held); this.wake(); } catch (e) { this.close(String(e)); } });
      return Promise.resolve();
    }
    return this.writeHost(type, data);
  };

  private writeHost = (type: number, data: Buffer): Promise<void> => new Promise((resolve, reject) => {
    if (!this.socket || this.socket.destroyed) return reject(new Error("closed game connection"));
    this.socket.write(frame(type, data), err => err ? reject(err) : resolve());
  });

  private send(type: number, data: Buffer = Buffer.alloc(0)) {
    void this.write(type, data).catch(err => this.close(String(err)));
  }

  private receive(type: number, data: Buffer) {
    if (this.status === "closed" || this.status === "ended") return;
    if (type === STOC.error && data[0] === 3 && this.proposed) {
      // ERRMSG_SIDEERROR: the host kept the previous deck; ask again.
      this.proposed = undefined;
      this.decisions.retry();
      this.wake();
      return;
    }
    if (type === STOC.duelStart && this.proposed) { this.current = this.proposed; this.proposed = undefined; }
    const ack = this.seat.receive(type, data);
    if (ack !== undefined) {
      this.clock = { seconds: data.readUInt16LE(2), observed_at: new Date().toISOString() };
      this.send(ack);
    }
    if (type === STOC.join) {
      const time = data.readUInt16LE(18);
      this.hostInfo = { banlist: data.readUInt32LE(), mode: data[5], master_rule: data[6], time_limit_sec: time };
      if (this.hostInfo.banlist !== 0x73ec4051 || data[4] !== 0 || data[6] !== 2 || data[7] !== 0)
        throw new Error("expected a deck-checked OCG 1103 MR2 room");
    }
    if (type === STOC.type && !this.deckSent) {
      this.deckSent = true;
      this.send(CTOS.updateDeck, encodeDeck(this.deck));
      // Server builds (SRVPro, the loopback host) ready a seat on its deck; a client-hosted LAN room needs CTOS_HS_READY.
      this.send(CTOS.ready);
    }
    if (this.seat.takeStart()) this.send(CTOS.start);
    if (type === STOC.duelEnd) {
      this.decisions.invalidate();
      this.status = "ended";
    } else if (type === STOC.changeSide) {
      this.decisions.open(sideQuestion(this.current, this.cards, deck => this.proposed = deck));
    } else if (this.status === "waiting") {
      if (type === STOC.selectHand || type === STOC.selectTurn) {
        this.decisions.open(lobbyQuestion(type === STOC.selectHand ? "hand" : "turn"));
      } else if (type === STOC.game) this.receiveGame(data);
    }
    this.wake();
  }

  private unsupported(reason: string) {
    this.decisions.invalidate();
    this.status = "unsupported";
    this.reason = reason;
  }

  private receiveGame(data: Buffer) {
    const msg = data.readUInt8();
    if (msg === MSG.RETRY) {
      this.followUp = undefined;
      this.decisions.retry();
      return;
    }
    if (!QUESTIONS.has(msg)) {
      if (msg === MSG.START || msg === MSG.WIN) { this.decisions.invalidate(); this.followUp = undefined; this.chainOverride = undefined; }
      if (msg === MSG.START) {
        this.clock = null; this.boardWarning = undefined; this.held = undefined;
        this.askChainMode = false; this.chainMode = this.chainSetting === "default" ? "default" : "all";
        this.lastView = undefined;
      }
      if (msg === MSG.NEW_TURN || msg === MSG.NEW_PHASE) this.followUp = undefined;
      try {
        this.duel.apply(data);
        if (msg === MSG.NEW_TURN) {
          if (this.chainOverride && this.duel.turn > this.chainOverride.targetTurn) this.chainOverride = undefined;
          const overridden = this.chainOverride && this.duel.turn === this.chainOverride.targetTurn;
          if (this.chainSetting === "ask" && !overridden) this.askChainMode = true;
          else if (this.chainSetting !== "ask") this.chainMode = this.chainSetting;
        } else if (msg === MSG.NEW_PHASE && this.chainOverride && this.duel.turn === this.chainOverride.targetTurn) {
          if ((this.chainOverride.until === "battle" && BATTLE_OR_END.has(this.duel.phase ?? ""))
            || (this.chainOverride.until === "end" && this.duel.phase === "end")) {
            this.chainOverride = undefined;
          }
        }
        if (msg === MSG.WIN && this.duel.result) {
          this.score.games++;
          const w = this.duel.result.winner;
          if (w === "self") this.score.wins++; else if (w === "opponent") this.score.losses++; else this.score.draws++;
        }
      } catch (error) {
        if (this.strict || msg === MSG.START) throw error;
        this.boardWarning ??= `board tracking failed at message ${msg} (${error instanceof Error ? error.message : error}); the board may be inaccurate, prompts are still exact`;
      }
      return;
    }
    if (this.askChainMode) {
      this.askChainMode = false;
      this.held = data;
      this.decisions.open(chainModeQuestion(this.duel.turn, this.duel.turnPlayer === this.duel.self));
      return;
    }
    this.openCore(data);
  }

  private openCore(data: Buffer) {
    const self = this.seat.controller;
    if (self === undefined) throw new Error("decision before MSG_START");
    const hint = this.duel.selectHint ? this.cards.describe(this.duel.selectHint) : undefined;
    this.duel.selectHint = 0;
    const effectiveChainMode = this.chainOverride && this.duel.turn === this.chainOverride.targetTurn
      ? this.chainOverride.mode : this.chainMode;
    const question = coreQuestion(data, { state: this.duel, cards: this.cards, self, hint, timing: this.duel.timing,
      chainMode: this.boardWarning && effectiveChainMode === "chain_only" ? "all" : effectiveChainMode });
    this.duel.timing = undefined;
    if (!question) throw new Error("unhandled 706 decision " + data[0]);
    const followUp = this.followUp;
    this.followUp = undefined;
    question.auto = automaticAnswer(question, this.autoPlace, followUp === "single");
    // Chaos Sorcerer banishes an unordered LIGHT/DARK pair. Other stepwise
    // selections can reveal new options depending on which card is chosen first.
    if ((followUp === "chaos_pair" || followUp === "chaos_partner")
      && question.kind === "select_cards_one_by_one" && question.cancel_id === "cancel"
      && question.min === 2 && question.max === 2
      && question.choices.every(c => c.ref?.startsWith("me:grave:"))) {
      const remaining = question.choices.filter(c => c.action === "select");
      const selected = question.choices.length - remaining.length;
      if (followUp === "chaos_pair" && selected === 0 && remaining.length >= 2) {
        this.followUp = "chaos_partner";
        if (remaining.length === 2) question.auto = [remaining[0].id];
      } else if (followUp === "chaos_partner" && selected === 1 && remaining.length === 1) {
        question.auto = [remaining[0].id];
      }
    }
    const prompt = this.decisions.open(question);
    if (question.auto) {
      // Like the 706 client's "wait for chain" option: pass after a short random pause, so an opponent
      // cannot tell an automatic pass from a considered one by its speed.
      const [lo, hi] = this.autoDelayMs;
      const send = () => {
        if (this.decisions.question !== question) return;
        const answer = question.auto!;
        // Preserve visible information from forced prompts, even if the card disappears before the next board.
        // Routine chain passes and own-field single-zone auto-placements (already in events) are omitted.
        const routineZone = question.kind === "select_zone" && this.autoPlace && answer.length === 1
          && /^me:(?:mzone|szone):[0-4]$/.test(answer[0]);
        if (!(question.kind === "chain" && answer[0] === "pass") && !routineZone) {
          this.automaticActions.push({ kind: question.kind, hint: question.hint, answer,
            choices: question.choices.filter(c => answer.includes(c.id)) });
        }
        void this.decisions.submit(prompt.prompt_id, answer, this.write).then(r => {
          if (r.status === "unknown") this.close("automatic response delivery unknown");
        }).catch(e => this.close("automatic response failed: " + String(e)));
      };
      if (hi > 0) setTimeout(send, lo + Math.random() * (hi - lo)); else send();
    }
  }

  /** Cards seen for the first time in this session, so the model gets each card text once. */
  private newCards(view: unknown) {
    if (this.cardText === "never") return undefined;
    const codes = new Set<number>();
    JSON.stringify(view, (k, v) => { if (k === "code" && typeof v === "number" && v) codes.add(v); return v; });
    const sheets = [];
    for (const code of codes) {
      if (this.seenCodes.has(code)) continue;
      this.seenCodes.add(code);
      const c = this.cards.card(code);
      if (c) sheets.push(cardSheet(c));
    }
    return sheets.length ? sheets : undefined;
  }

  /** The next state carries the whole board (get_state with full_board). */
  requestFullBoard() { this.wantFull = true; }

  /** Events of the current game from a turn on (all public play plus this seat's own draws and reveals). */
  history(fromTurn: number, limit: number) { return eventHistory(this.duel.events, fromTurn, limit); }

  state() {
    const prompt = this.decisions.view();
    const status = prompt ? "decision" : this.status;
    const started = this.duel.self !== undefined;
    const resync = this.wantFull;
    const fullBoard = started ? this.duel.view() : undefined;
    // After the first full board, give only the parts that changed since the last state this seat was given.
    let board: unknown, boardChanges: Record<string, unknown> | undefined;
    if (fullBoard) {
      if (this.fullBoard || this.wantFull || !this.lastView) board = fullBoard;
      else if (!(boardChanges = diffView(this.lastView, fullBoard))) board = "unchanged";
      this.lastView = fullBoard;
      this.wantFull = false;
    }
    const all = this.duel.events;
    const fresh = all.filter(e => e.seq > this.eventCursor);
    if (all.length) this.eventCursor = all[all.length - 1].seq;
    const events = fresh.slice(-MAX_EVENTS).map(e => e.text);
    const result = this.duel.result;
    const automaticActions = this.automaticActions.splice(0);
    const siding = this.compact && prompt?.kind === "side_deck";
    const newCards = this.newCards({ board: fullBoard, prompt: siding ? undefined : prompt, automaticActions });
    const matchObj = this.hostInfo?.mode === 1 ? { ...this.score, deck_changed: !sameDeck(this.current, this.deck) } : undefined;
    let includeMatch = !!matchObj;
    if (matchObj && this.compact) {
      const key = JSON.stringify(matchObj);
      includeMatch = resync || key !== this.lastMatchKey || !started || !!result || prompt?.kind === "side_deck" || status === "ended";
      this.lastMatchKey = key;
    }
    const outBoard = this.compact && board && typeof board === "object" ? stripCodes(board) : board;
    const outBoardChanges = this.compact && boardChanges ? stripCodes(boardChanges) as Record<string, unknown> : boardChanges;
    const outPrompt = this.compact && prompt ? compactPrompt(prompt) : prompt;
    const outAuto = this.compact && automaticActions.length ? stripCodes(automaticActions) as typeof automaticActions : automaticActions;
    const outClock = this.clock ? (this.compact ? { seconds_left: this.clock.seconds } : { seconds_left: this.clock.seconds, observed_at: this.clock.observed_at }) : undefined;
    return {
      status, ...(this.reason ? { reason: this.reason } : {}),
      ...(result ? { result } : {}),
      ...(includeMatch ? { match: matchObj } : {}),
      ...(!started || resync ? { seat: this.seat.seat ?? null, host_info: this.hostInfo } : {}),
      ...(resync ? { chain_timing: { setting: this.chainSetting, base: this.chainMode, override: this.chainOverride ?? null } } : {}),
      ...(outClock ? { clock: outClock } : {}),
      ...(fresh.length > MAX_EVENTS ? { events_truncated: fresh.length - MAX_EVENTS } : {}),
      events, ...(outBoard !== undefined ? { board: outBoard } : {}), ...(outBoardChanges ? { board_changes: outBoardChanges } : {}), prompt: outPrompt, ...(this.boardWarning ? { board_warning: this.boardWarning } : {}),
      ...(outAuto.length ? { automatic_actions: outAuto } : {}),
      ...(siding ? { opponent_seen: this.duel.revealedOpponentCards(), main_types: this.mainTypes() } : {}),
      new_cards: newCards,
      next_tool: status === "waiting" ? "wait_decision" : status === "decision" ? "submit_decision" : undefined,
    };
  }

  private mainTypes() {
    const counts = { monsters: 0, spells: 0, traps: 0, unknown: 0 };
    for (const code of this.current.main) {
      const type = this.cards.card(code)?.type ?? 0;
      counts[type & 1 ? "monsters" : type & 2 ? "spells" : type & 4 ? "traps" : "unknown"]++;
    }
    return counts;
  }

  private wake() { for (const notify of [...this.listeners]) notify(); }

  private until(ready: () => boolean, ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        this.listeners.delete(check);
        signal?.removeEventListener("abort", abort);
      };
      const check = () => { if (ready()) { finish(); resolve(); } };
      const abort = () => { finish(); reject(new Error("tool wait cancelled")); };
      const timer = setTimeout(() => { finish(); resolve(); }, ms);
      this.listeners.add(check);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort(); else check();
    });
  }

  private settled() {
    const q = this.decisions.question;
    return (!!q && !q.auto) || this.status !== "waiting";
  }

  async wait(ms: number, signal?: AbortSignal) {
    await this.until(() => this.settled(), ms, signal);
    return this.state();
  }

  private applyChainOverride(mode: ChainOverrideMode | undefined, chosenAction?: string) {
    if (!mode) return;
    if (mode === "default") { this.chainOverride = undefined; this.chainMode = "default"; return; }
    const nextTurn = chosenAction === "end_turn" || chosenAction === "end_phase" || this.duel.phase === "end";
    const targetTurn = this.duel.turn + (nextTurn ? 1 : 0);
    if (mode === "all_this_turn") this.chainOverride = { mode: "all", until: "turn", targetTurn };
    else if (mode === "chain_only_this_turn") this.chainOverride = { mode: "chain_only", until: "turn", targetTurn };
    else if (mode === "off_this_turn") this.chainOverride = { mode: "off", until: "turn", targetTurn };
    else if (mode === "off_until_battle") this.chainOverride = { mode: "off", until: "battle", targetTurn };
    else if (mode === "off_until_end") this.chainOverride = { mode: "off", until: "end", targetTurn };
  }

  async submit(id: string, answer: string[], waitMs: number, signal?: AbortSignal, chainMode?: ChainOverrideMode) {
    // A surrender can invalidate an unanswered prompt while the client is thinking.
    if (this.decisions.wasInvalidated(id)) {
      return { receipt: { prompt_id: id, answer, status: "stale" as const },
        next: { ...this.state(), stale_prompt_id: id } };
    }
    const curQ = this.decisions.question;
    const fresh = this.decisions.view()?.prompt_id === id;
    const chosen = fresh && curQ && (curQ.kind === "main_phase" || curQ.kind === "battle_phase") && answer.length === 1
      ? curQ.choices.find(c => c.id === answer[0]) : undefined;
    const chosenAction = chosen?.action;
    const prevFollowUp = this.followUp;
    const prevOverride = this.chainOverride;
    const prevMode = this.chainMode;
    if (fresh) this.applyChainOverride(chainMode, chosenAction);
    if (chosenAction === "special_summon") this.followUp = chosen?.code === 9596126 ? "chaos_pair" : "single";
    else if (chosenAction === "attack") this.followUp = "single";
    else if (fresh && answer[0] === "cancel") this.followUp = undefined;
    let receipt;
    try {
      receipt = await this.decisions.submit(id, answer, this.write);
    } catch (e) {
      this.followUp = prevFollowUp;
      this.chainOverride = prevOverride;
      this.chainMode = prevMode;
      throw e;
    }
    if (fresh) this.decisionsMade++;
    if (receipt.status === "unknown") { this.followUp = undefined; this.close("response delivery unknown"); }
    return { receipt, next: fresh && waitMs && receipt.status === "sent" ? await this.wait(waitMs, signal) : undefined };
  }

  close(reason = "left room") {
    if (this.status === "closed") return;
    if (this.status !== "ended") { this.status = "closed"; this.reason = reason; }
    this.decisions.disconnected();
    this.socket?.destroy();
    this.wake();
  }
}

function sameDeck(a: Deck, b: Deck) {
  const key = (d: Deck) => (["main", "extra", "side"] as const).map(z => [...d[z]].sort((x, y) => x - y).join(",")).join("|");
  return key(a) === key(b);
}

/** This seat's event log from a turn on, newest lines kept when over the limit (get_state history). */
export function eventHistory(events: readonly { turn: number; text: string }[], fromTurn: number, limit: number) {
  const picked = events.filter(e => e.turn >= fromTurn);
  const lines = picked.slice(-limit).map(e => ({ turn: e.turn, text: e.text }));
  return { from_turn: fromTurn, ...(picked.length > limit ? { truncated: picked.length - limit } : {}), lines };
}

const GENERIC_HINTS = new Set([
  "Choose your next action in the Main Phase.",
  "Choose your next action in the Battle Phase.",
  "Respond with a chain, or pass.",
]);

function stripCodes(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripCodes);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === "code") continue;
      out[k] = stripCodes(v);
    }
    return out;
  }
  return value;
}

function compactPrompt<T extends { kind: string; hint?: string }>(prompt: T): T {
  const base = prompt.kind === "side_deck" ? { ...prompt } : stripCodes(prompt) as T;
  if (base.hint && GENERIC_HINTS.has(base.hint)) delete base.hint;
  return base;
}

/** Piles that mostly grow at the end: when they only grew, send the new cards and the count instead of the whole list. */
const PILES = new Set(["graveyard", "banished"]);

type ExtraGroup = { name: string; code: number; count: number; faceup?: boolean };

function diffExtra(oldList: ExtraGroup[], newList: ExtraGroup[]): ExtraGroup[] | undefined {
  const key = (g: ExtraGroup) => `${g.code}:${g.faceup ? 1 : 0}`;
  const prev = new Map(oldList.map(g => [key(g), g]));
  const next = new Map(newList.map(g => [key(g), g]));
  const changed: ExtraGroup[] = [];
  for (const [k, g] of next) {
    if (prev.get(k)?.count !== g.count) changed.push(g);
  }
  for (const [k, g] of prev) {
    if (!next.has(k)) changed.push({ ...g, count: 0 });
  }
  return changed.length > 0 && changed.length < newList.length ? changed : undefined;
}

/** Top-level board fields and per-side fields whose value changed; undefined when nothing did. */
export function diffView(before: Record<string, unknown>, after: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  for (const [key, value] of Object.entries(after)) {
    if (key === "you" || key === "opponent") {
      const prev = (before[key] ?? {}) as Record<string, unknown>, side: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v === undefined || same(prev[k], v)) continue;
        const old = prev[k];
        if (PILES.has(k) && Array.isArray(old) && Array.isArray(v) && v.length > old.length && same(old, v.slice(0, old.length))) {
          side[k + "_added"] = v.slice(old.length);
          side[k + "_count"] = v.length;
        } else if (k === "extra" && Array.isArray(old) && Array.isArray(v)) {
          const delta = diffExtra(old as ExtraGroup[], v as ExtraGroup[]);
          if (delta) side.extra_changed = delta;
          else side.extra = v;
        } else side[k] = v;
      }
      if (prev.confirmed_hand !== undefined && (value as Record<string, unknown>).confirmed_hand === undefined) {
        side.confirmed_hand = [];
      }
      if (Object.keys(side).length) out[key] = side;
    } else if (!same(before[key], value)) out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}
