import { createConnection, type Socket } from "node:net";
import { CardLibrary, cardSheet } from "./cards.js";
import { Decisions, LOCAL_PACKET, chainModeQuestion, coreQuestion, lobbyQuestion, sideQuestion } from "./decisions.js";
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
  private askChainMode = false;
  private held?: Buffer;
  /** Give the whole board every time (stateless callers such as auto-play); otherwise only what changed. */
  fullBoard = false;
  private wantFull = false;
  decisionsMade = 0;

  /** Set when board tracking failed; prompts still come straight from the host. */
  private boardWarning?: string;
  /** The deck used in the current game; changes only when the host accepts a side deck. */
  private current: Deck;
  private proposed?: Deck;
  private score = { games: 0, wins: 0, losses: 0, draws: 0 };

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
      this.decisions.retry();
      return;
    }
    if (!QUESTIONS.has(msg)) {
      if (msg === MSG.START || msg === MSG.WIN) this.decisions.invalidate();
      if (msg === MSG.START) { this.clock = null; this.boardWarning = undefined; this.held = undefined; this.askChainMode = false; }
      if (msg === MSG.NEW_TURN) {
        if (this.chainSetting === "ask") this.askChainMode = true;
        else this.chainMode = this.chainSetting;
      }
      try {
        this.duel.apply(data);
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
    const question = coreQuestion(data, { state: this.duel, cards: this.cards, self, hint, timing: this.duel.timing, chainMode: this.chainMode });
    if (!question) throw new Error("unhandled 706 decision " + data[0]);
    const prompt = this.decisions.open(question);
    if (question.auto) {
      // Like the 706 client's "wait for chain" option: pass after a short random pause, so an opponent
      // cannot tell an automatic pass from a considered one by its speed.
      const [lo, hi] = this.autoDelayMs;
      const send = () => {
        if (this.decisions.question !== question) return;
        void this.decisions.submit(prompt.prompt_id, question.auto!, this.write).then(r => {
          if (r.status === "unknown") this.close("automatic response delivery unknown");
        });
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
    const fullBoard = started ? this.duel.view() : undefined;
    // After the first full board, give only the parts that changed since the last state this seat was given.
    let board: unknown, boardChanges: Record<string, unknown> | undefined;
    if (fullBoard) {
      if (this.fullBoard || this.wantFull || !this.lastView) board = fullBoard;
      else board = (boardChanges = diffView(this.lastView, fullBoard)) ? undefined : "unchanged";
      this.lastView = fullBoard;
      this.wantFull = false;
    }
    const all = this.duel.events;
    const fresh = all.filter(e => e.seq > this.eventCursor);
    if (all.length) this.eventCursor = all[all.length - 1].seq;
    const events = fresh.slice(-MAX_EVENTS).map(e => e.text);
    const result = this.duel.result;
    return {
      status, ...(this.reason ? { reason: this.reason } : {}),
      ...(result ? { result } : {}),
      ...(this.hostInfo?.mode === 1 ? { match: { ...this.score, deck_changed: !sameDeck(this.current, this.deck) } } : {}),
      ...(started ? {} : { seat: this.seat.seat ?? null, host_info: this.hostInfo }),
      ...(this.clock ? { clock: { seconds_left: this.clock.seconds, observed_at: this.clock.observed_at } } : {}),
      ...(fresh.length > MAX_EVENTS ? { events_truncated: fresh.length - MAX_EVENTS } : {}),
      events, ...(board !== undefined ? { board } : {}), ...(boardChanges ? { board_changes: boardChanges } : {}), prompt, ...(this.boardWarning ? { board_warning: this.boardWarning } : {}),
      new_cards: this.newCards({ board: fullBoard, prompt }),
      next_tool: status === "waiting" ? "wait_decision" : status === "decision" ? "submit_decision" : undefined,
    };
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

  async submit(id: string, answer: string[], waitMs: number, signal?: AbortSignal) {
    const fresh = this.decisions.view()?.prompt_id === id;
    const receipt = await this.decisions.submit(id, answer, this.write);
    if (fresh) this.decisionsMade++;
    if (receipt.status === "unknown") this.close("response delivery unknown");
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

/** Piles that mostly grow at the end: when they only grew, send the new cards and the count instead of the whole list. */
const PILES = new Set(["graveyard", "banished"]);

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
        } else side[k] = v;
      }
      if (Object.keys(side).length) out[key] = side;
    } else if (!same(before[key], value)) out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}
