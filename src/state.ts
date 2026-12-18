import { CardLibrary } from "./cards.js";
import { ATTRIBUTES, HINT, LOCATION, MSG, PHASES, POS, QUERY, RACES, TYPE, flagNames, positionName } from "./protocol/constants.js";
import { Reader, type Place } from "./protocol/reader.js";

/** One card as this seat's 706 client would know it. */
export interface Card {
  code: number;
  position: number;
  controller: number;
  location: number;
  sequence: number;
  overlay: Card[];
  overlayOf?: Card;
  counters: Map<number, number>;
  equipTarget?: Card;
  targets: Set<Card>;
  q: Partial<Record<"alias" | "type" | "level" | "rank" | "attribute" | "race" | "attack" | "defense" |
    "baseAttack" | "baseDefense" | "reason" | "owner" | "status", number>>;
  /** Last publicly confirmed code while this card sits unshuffled in the opponent's hand. */
  confirmedCode?: number;
}

interface ChainLink {
  card?: Card;
  code: number;
  player: number;
  location: number;
  sequence: number;
  desc: number;
  targets: Card[];
  solving?: boolean;
  negated?: boolean;
}

function blank(code = 0): Card {
  return { code, position: 0, controller: 0, location: 0, sequence: 0, overlay: [], counters: new Map(), targets: new Set(), q: {} };
}

const ZONES = { [LOCATION.MZONE]: 7, [LOCATION.SZONE]: 8 } as Record<number, number>;
const LISTS = ["deck", "hand", "grave", "removed", "extra"] as const;

class Side {
  deck: Card[] = [];
  hand: Card[] = [];
  grave: Card[] = [];
  removed: Card[] = [];
  extra: Card[] = [];
  mzone: (Card | null)[] = Array(7).fill(null);
  szone: (Card | null)[] = Array(8).fill(null);
}

export interface DuelEvent { seq: number; turn: number; text: string; }

/**
 * Seat-visible duel state. Fed with every STOC_GAME_MSG this seat receives; the host has
 * already blanked what this seat may not see, and view() hides the opponent's private cards.
 */
export class DuelState {
  sides = [new Side(), new Side()];
  lp = [0, 0];
  turn = 0;
  turnPlayer?: number;
  phase?: string;
  self?: number;
  chain: ChainLink[] = [];
  private pendingChain?: ChainLink;
  selectHint = 0;
  /** Last HINT_EVENT text, e.g. the battle timing the next chain prompt is about. */
  timing?: string;
  events: DuelEvent[] = [];
  private eventSeq = 0;
  result?: { winner: "self" | "opponent" | "draw"; reason: string };
  disabledZones = 0;
  attack?: { attacker?: Card; target?: Card };
  /** Seat-visible multiset of card codes confirmed in the opponent's hand and not yet seen leaving publicly. */
  private opponentConfirmedHand: number[] = [];
  private opponentSeen = new Set<number>();
  private normalSummons = [0, 0];
  private attacks = new Set<Card>();

  private observe(player: number, code: number) {
    if (code && player !== this.self) this.opponentSeen.add(code);
  }

  /** Arithmetic only. Target-specific material rules remain with the host. */
  synchroSums(level: number) {
    const pool = this.sides[this.self ?? 0].mzone.flatMap(c => {
      if (!c || !(c.position & POS.FACEUP)) return [];
      const data = this.cards.card(c.code);
      const type = c.q.type ?? data?.type ?? 0, lv = c.q.level ?? data?.level;
      if (!lv || !type || (type & (TYPE.XYZ | TYPE.LINK))) return [];
      return [{ ref: this.ref(c), level: lv, tuner: !!(type & TYPE.TUNER) }];
    });
    const sums: string[][] = [];
    for (let mask = 1; mask < 1 << pool.length; mask++) {
      const group = pool.filter((_, i) => mask & (1 << i));
      if (group.length >= 2 && group.filter(c => c.tuner).length === 1
          && group.reduce((n, c) => n + c.level, 0) === level) sums.push(group.map(c => c.ref));
    }
    return { level, pool, sums, note: "Level sums only. Check summon and material restrictions in the prompt and card text." };
  }

  revealedOpponentCards() {
    return [...this.opponentSeen].map(code => this.cards.name(code) ?? "#" + code);
  }

  // Shuffling breaks slot identity. A later partial reveal may show the same copies again.
  private reconcileHand(player: number, departed?: number) {
    const hand = this.sides[player].hand;
    const bound = hand.flatMap(c => c.confirmedCode ? [c.confirmedCode] : []);
    const remaining = this.opponentConfirmedHand.slice();
    for (const code of bound) {
      const i = remaining.indexOf(code);
      if (i >= 0) remaining.splice(i, 1);
    }
    // After an unidentified departure no particular unbound copy is guaranteed.
    this.opponentConfirmedHand = departed === 0 || bound.length + remaining.length > hand.length
      ? bound : [...bound, ...remaining];
  }

  constructor(private cards: CardLibrary) {}

  private recordOpponentHandCard(card: Card | undefined, code: number) {
    if (!code || !card || this.self === undefined || card.controller === this.self || card.location !== LOCATION.HAND) return;
    this.observe(card.controller, code);
    if (card.confirmedCode === code) return;
    if (card.confirmedCode) this.removeOpponentConfirmed(card.confirmedCode);
    card.confirmedCode = code;
    this.opponentConfirmedHand.push(code);
  }

  private removeOpponentConfirmed(code: number) {
    if (!code) return;
    const i = this.opponentConfirmedHand.indexOf(code);
    if (i >= 0) this.opponentConfirmedHand.splice(i, 1);
  }

  // ---- helpers -------------------------------------------------------------
  private who(player: number) { return player === this.self ? "You" : "Opponent"; }
  private log(text: string) { this.events.push({ seq: ++this.eventSeq, turn: this.turn, text }); }

  list(player: number, location: number): Card[] | undefined {
    const side = this.sides[player];
    switch (location) {
      case LOCATION.DECK: return side.deck;
      case LOCATION.HAND: return side.hand;
      case LOCATION.GRAVE: return side.grave;
      case LOCATION.REMOVED: return side.removed;
      case LOCATION.EXTRA: return side.extra;
    }
    return undefined;
  }

  get(player: number, location: number, sequence: number, sub = 0): Card | undefined {
    if (player > 1) return undefined;
    if (location & LOCATION.OVERLAY) return this.get(player, location & 0x7f, sequence)?.overlay[sub];
    const side = this.sides[player];
    if (location === LOCATION.MZONE) return side.mzone[sequence] ?? undefined;
    if (location === LOCATION.SZONE) return side.szone[sequence] ?? undefined;
    return this.list(player, location)?.[sequence];
  }

  private must(p: Place | { controller: number; location: number; sequence: number; sub?: number }): Card {
    const card = this.get(p.controller, p.location, p.sequence, p.sub ?? 0);
    if (!card) throw new Error(`state desync: no card at ${p.controller}/${p.location}/${p.sequence}`);
    return card;
  }

  private add(card: Card, player: number, location: number, sequence: number) {
    card.controller = player;
    card.location = location;
    card.sequence = sequence;
    const side = this.sides[player];
    if (location === LOCATION.MZONE || location === LOCATION.SZONE) {
      const zone = location === LOCATION.MZONE ? side.mzone : side.szone;
      if (zone[sequence]) throw new Error(`state desync: zone ${player}/${location}/${sequence} occupied`);
      zone[sequence] = card;
      return;
    }
    const list = this.list(player, location);
    if (!list) throw new Error("cannot place card at location " + location);
    if (location === LOCATION.DECK && sequence === 0 && list.length) list.unshift(card);
    else if (location === LOCATION.EXTRA && !(card.position & POS.FACEUP)) {
      // Face-down Extra Deck cards stay in front of face-up ones.
      const firstUp = list.findIndex(c => c.position & POS.FACEUP);
      list.splice(firstUp < 0 ? list.length : firstUp, 0, card);
    } else list.push(card);
    if (location === LOCATION.DECK) { card.q = {}; this.clearTargets(card); }
    list.forEach((c, i) => c.sequence = i);
  }

  private remove(player: number, location: number, sequence: number): Card {
    const side = this.sides[player];
    if (location === LOCATION.MZONE || location === LOCATION.SZONE) {
      const zone = location === LOCATION.MZONE ? side.mzone : side.szone;
      const card = zone[sequence];
      if (!card) throw new Error(`state desync: empty zone ${player}/${location}/${sequence}`);
      zone[sequence] = null;
      return card;
    }
    const list = this.list(player, location);
    const card = list?.[sequence];
    if (!list || !card) throw new Error(`state desync: no card ${player}/${location}/${sequence}`);
    list.splice(sequence, 1);
    list.forEach((c, i) => c.sequence = i);
    return card;
  }

  private clearTargets(card: Card) {
    for (const t of card.targets) t.targets.delete(card);
    card.targets.clear();
  }

  private detachEquip(card: Card) {
    card.equipTarget = undefined;
  }

  label(card: Card | undefined, code = card?.code ?? 0): string {
    if (!card && !code) return "a card";
    const visible = card ? this.visibleCode(card) : code;
    const name = visible ? this.cards.name(visible) ?? `#${visible}` : "a face-down card";
    return card ? `${name} (${this.ref(card)})` : name;
  }

  ref(card: Card): string {
    const owner = card.controller === this.self ? "me" : "op";
    if (card.overlayOf) return `${this.ref(card.overlayOf)}:m${card.overlayOf.overlay.indexOf(card)}`;
    const loc = { 1: "deck", 2: "hand", 4: "mzone", 8: "szone", 0x10: "grave", 0x20: "banished", 0x40: "extra" }[card.location] ?? "loc" + card.location;
    return `${owner}:${loc}:${card.sequence}`;
  }

  refOf(p: { controller: number; location: number; sequence: number }) {
    const owner = p.controller === this.self ? "me" : "op";
    const loc = { 1: "deck", 2: "hand", 4: "mzone", 8: "szone", 0x10: "grave", 0x20: "banished", 0x40: "extra" }[p.location & 0x7f] ?? "loc" + p.location;
    return `${owner}:${loc}:${p.sequence}`;
  }

  /** The code this seat may see; opponent's hidden cards and all deck cards report 0. */
  visibleCode(card: Card): number {
    if (card.controller === this.self && !card.overlayOf) {
      return card.location === LOCATION.DECK ? 0 : card.code;
    }
    if (card.overlayOf) return card.code;
    switch (card.location) {
      case LOCATION.DECK: return 0;
      case LOCATION.HAND: return card.position & POS.FACEUP ? card.code : 0;
      case LOCATION.EXTRA: return card.position & POS.FACEUP ? card.code : 0;
      case LOCATION.MZONE: case LOCATION.SZONE: case LOCATION.REMOVED:
        return card.position & POS.FACEDOWN ? 0 : card.code;
    }
    return card.code;
  }

  // ---- message handling ------------------------------------------------------
  apply(data: Buffer) {
    const r = new Reader(data, 1);
    const msg = data[0];
    switch (msg) {
      case MSG.START: {
        const type = r.u8();
        r.u8();
        this.self = type & 0xf;
        this.sides = [new Side(), new Side()];
        this.lp = [r.i32(), r.i32()];
        for (const side of this.sides) {
          side.deck = Array.from({ length: r.u16() }, () => blank());
          side.extra = Array.from({ length: r.u16() }, () => blank());
        }
        this.sides.forEach((side, p) => {
          side.deck.forEach((c, i) => Object.assign(c, { controller: p, location: LOCATION.DECK, sequence: i, position: POS.FACEDOWN_DEFENSE }));
          side.extra.forEach((c, i) => Object.assign(c, { controller: p, location: LOCATION.EXTRA, sequence: i, position: POS.FACEDOWN_DEFENSE }));
        });
        this.turn = 0; this.turnPlayer = undefined; this.phase = undefined; this.chain = []; this.result = undefined;
        this.opponentConfirmedHand = [];
        this.opponentSeen.clear();
        this.attacks.clear();
        this.normalSummons = [0, 0];
        this.attack = this.timing = this.pendingChain = undefined;
        this.selectHint = 0;
        this.log("Duel started. You go " + (this.self === 0 ? "first" : "second") + ".");
        break;
      }
      case MSG.HINT: this.hint(r.u8(), r.u8(), r.u32()); break;
      case MSG.WIN: {
        const player = r.u8(), reason = r.u8();
        const why = this.cards.victoryText(reason) ?? "reason " + reason;
        this.result = { winner: player > 1 ? "draw" : player === this.self ? "self" : "opponent", reason: why };
        this.log(player > 1 ? `The duel is a draw (${why}).` : `${player === this.self ? "You win" : "Opponent wins"}: ${why}.`);
        break;
      }
      case MSG.UPDATE_DATA: this.updateData(r.u8(), r.u8(), r); break;
      case MSG.UPDATE_CARD: {
        const player = r.u8(), loc = r.u8(), seq = r.u8();
        const len = r.i32();
        const card = this.get(player, loc, seq);
        if (len > 8 && card) this.updateInfo(card, new Reader(data.subarray(0, r.offset - 4 + len), r.offset));
        r.offset = data.length;
        break;
      }
      case MSG.SHUFFLE_DECK: {
        const player = r.u8();
        for (const c of this.sides[player].deck) c.code = 0;
        this.log(`${this.who(player)} shuffled the Deck.`);
        break;
      }
      case MSG.SHUFFLE_HAND: {
        const player = r.u8(), count = r.u8();
        const hand = this.sides[player].hand;
        if (count !== hand.length) throw new Error(`state desync: hand of ${player} has ${hand.length}, shuffle says ${count}`);
        for (const c of hand) c.code = r.u32();
        if (player !== this.self) for (const c of hand) { c.position = POS.FACEDOWN_DEFENSE; c.confirmedCode = undefined; }
        this.log(`${this.who(player)} shuffled the hand.`);
        break;
      }
      case MSG.SHUFFLE_EXTRA: {
        const player = r.u8(), count = r.u8();
        const down = this.sides[player].extra.filter(c => !(c.position & POS.FACEUP));
        if (count !== down.length) throw new Error("state desync: extra shuffle count");
        for (const c of down) c.code = r.u32();
        break;
      }
      case MSG.REFRESH_DECK: r.u8(); break;
      case MSG.SWAP_GRAVE_DECK: {
        const player = r.u8();
        const side = this.sides[player];
        const oldDeck = side.deck, oldGrave = side.grave;
        side.grave = oldDeck;
        side.grave.forEach((c, i) => Object.assign(c, { location: LOCATION.GRAVE, sequence: i }));
        side.deck = [];
        const extraTypes = TYPE.FUSION | TYPE.SYNCHRO | TYPE.XYZ | TYPE.LINK;
        for (const c of oldGrave) {
          if ((c.q.type ?? this.cards.card(c.code)?.type ?? 0) & extraTypes) {
            c.position = POS.FACEDOWN_DEFENSE;
            this.add(c, player, LOCATION.EXTRA, 0);
          } else {
            side.deck.push(c);
            Object.assign(c, { location: LOCATION.DECK, sequence: side.deck.length - 1 });
          }
        }
        this.log(`${this.who(player)} swapped GY and Deck.`);
        break;
      }
      case MSG.REVERSE_DECK: case MSG.WAITING: break;
      case MSG.DECK_TOP: {
        const player = r.u8(), seq = r.u8(), code = r.u32();
        const deck = this.sides[player].deck;
        const card = deck[deck.length - 1 - seq];
        if (card) card.code = code & 0x7fffffff;
        break;
      }
      case MSG.CONFIRM_DECKTOP:
      case MSG.CONFIRM_EXTRATOP: {
        const player = r.u8(), count = r.u8();
        const names: string[] = [];
        const list = msg === MSG.CONFIRM_DECKTOP ? this.sides[player].deck : this.sides[player].extra;
        for (let i = 0; i < count; i++) {
          const code = r.u32(); r.skip(3);
          const card = list[list.length - 1 - i];
          if (card && code) card.code = code;
          names.push(code ? this.cards.name(code) ?? "#" + code : "?");
        }
        this.log(`${this.who(player)} revealed the top ${count} card(s) of the ${msg === MSG.CONFIRM_DECKTOP ? "Deck" : "Extra Deck"}: ${names.join(", ")}.`);
        break;
      }
      case MSG.CONFIRM_CARDS: {
        const player = r.u8(); r.u8();
        const count = r.u8();
        const names: string[] = [];
        for (let i = 0; i < count; i++) {
          const code = r.u32();
          const p = { controller: r.u8(), location: r.u8(), sequence: r.u8() };
          const card = this.get(p.controller, p.location, p.sequence);
          if (card && code) card.code = code;
          this.observe(p.controller, code);
          if (card && code && p.location === LOCATION.HAND && p.controller !== this.self) card.confirmedCode = code;
          names.push(`${code ? this.cards.name(code) ?? "#" + code : "?"} (${this.refOf(p)})`);
        }
        if (this.self !== undefined) this.reconcileHand(1 - this.self);
        this.log(`${this.who(player)} confirmed: ${names.join(", ")}.`);
        break;
      }
      case MSG.SHUFFLE_SET_CARD: {
        const loc = r.u8(), count = r.u8();
        const moved: Card[] = [];
        for (let i = 0; i < count; i++) {
          const card = this.must(r.place());
          card.code = 0;
          moved.push(card);
        }
        for (let i = 0; i < count; i++) {
          const p = r.place();
          if (!p.location) continue;
          const zone = loc === LOCATION.MZONE ? this.sides[p.controller].mzone : this.sides[p.controller].szone;
          const card = moved[i], from = card.sequence;
          const other = zone[p.sequence];
          zone[from] = other; zone[p.sequence] = card;
          card.sequence = p.sequence;
          if (other) other.sequence = from;
        }
        this.log("Set cards were shuffled.");
        break;
      }
      case MSG.NEW_TURN: {
        this.turnPlayer = r.u8() & 1;
        this.turn++;
        this.normalSummons = [0, 0];
        this.attacks.clear();
        this.attack = this.timing = undefined;
        this.phase = undefined;
        this.log(`Turn ${this.turn} (${this.turnPlayer === this.self ? "your" : "opponent's"} turn).`);
        break;
      }
      case MSG.NEW_PHASE: {
        this.phase = PHASES[r.u16()] ?? "unknown";
        this.timing = undefined;
        this.log(`Phase: ${this.phase}.`);
        break;
      }
      case MSG.MOVE: this.move(r); break;
      case MSG.POS_CHANGE: {
        const code = r.u32();
        const p = { controller: r.u8(), location: r.u8(), sequence: r.u8() };
        const prev = r.u8(), cur = r.u8();
        const card = this.must(p);
        if ((prev & POS.FACEUP) && (cur & POS.FACEDOWN)) { card.counters.clear(); this.clearTargets(card); }
        if (code) card.code = code;
        card.position = cur;
        this.log(`${this.label(card)} changed to ${positionName(cur)}.`);
        break;
      }
      case MSG.SET: {
        r.u32();
        const p = r.place();
        this.log(`${this.who(p.controller)} set a card (${this.refOf(p)}).`);
        break;
      }
      case MSG.SWAP: {
        r.u32(); const a = r.place(); r.u32(); const b = r.place();
        const ca = this.remove(a.controller, a.location, a.sequence);
        const cb = this.remove(b.controller, b.location, b.sequence);
        this.add(ca, b.controller, b.location, b.sequence);
        this.add(cb, a.controller, a.location, a.sequence);
        this.log(`${this.label(ca)} and ${this.label(cb)} swapped control.`);
        break;
      }
      case MSG.FIELD_DISABLED: this.disabledZones = r.u32(); break;
      case MSG.SUMMONING: case MSG.SPSUMMONING: case MSG.FLIPSUMMONING: {
        const code = r.u32();
        const p = r.place();
        const card = this.get(p.controller, p.location, p.sequence);
        if (card && code) card.code = code;
        if (card && msg === MSG.FLIPSUMMONING) card.position = p.sub;
        this.observe(p.controller, code);
        if (msg === MSG.SUMMONING) this.normalSummons[p.controller]++;
        const verb = { [MSG.SUMMONING]: "Normal Summoned", [MSG.SPSUMMONING]: "Special Summoned", [MSG.FLIPSUMMONING]: "Flip Summoned" }[msg];
        this.log(`${this.who(p.controller)} ${verb} ${code ? this.cards.name(code) ?? "#" + code : "a card"} (${this.refOf(p)}, ${positionName(p.sub)}).`);
        break;
      }
      case MSG.SUMMONED: case MSG.SPSUMMONED: case MSG.FLIPSUMMONED: break;
      case MSG.CHAINING: {
        const code = r.u32();
        const p = r.place();
        r.skip(3);
        const desc = r.u32(), ct = r.u8();
        const card = this.get(p.controller, p.location, p.sequence, p.sub);
        if (card && code) card.code = code;
        this.observe(p.controller, code);
        this.timing = undefined;
        this.pendingChain = { card, code, player: p.controller, location: p.location, sequence: p.sequence, desc, targets: [] };
        const effect = this.cards.describe(desc);
        this.log(`Chain link ${ct}: ${this.who(p.controller)} activated ${this.cards.name(code) ?? "#" + code} (${this.refOf(p)})${effect ? ` — ${effect}` : ""}.`);
        break;
      }
      case MSG.CHAINED: {
        r.u8();
        if (this.pendingChain) this.chain.push(this.pendingChain);
        this.pendingChain = undefined;
        break;
      }
      case MSG.CHAIN_SOLVING: {
        const ct = r.u8();
        const link = this.chain[ct - 1];
        if (link) link.solving = true;
        this.log(`Resolving chain link ${ct}.`);
        break;
      }
      case MSG.CHAIN_SOLVED: r.u8(); break;
      case MSG.CHAIN_END: this.chain = []; this.log("Chain ended."); break;
      case MSG.CHAIN_NEGATED: case MSG.CHAIN_DISABLED: {
        const ct = r.u8();
        const link = this.chain[ct - 1];
        if (link) link.negated = true;
        this.log(`Chain link ${ct} was ${msg === MSG.CHAIN_NEGATED ? "negated" : "disabled"}.`);
        break;
      }
      case MSG.RANDOM_SELECTED: {
        r.u8();
        const count = r.u8();
        const names = Array.from({ length: count }, () => { const p = r.place(); return this.label(this.get(p.controller, p.location, p.sequence, p.sub)); });
        this.log(`Randomly selected: ${names.join(", ")}.`);
        break;
      }
      case MSG.BECOME_TARGET: {
        const count = r.u8();
        const cards = Array.from({ length: count }, () => { const p = r.place(); return this.get(p.controller, p.location, p.sequence, p.sub); });
        const link = this.pendingChain ?? this.chain.at(-1);
        for (const c of cards) if (c && link) link.targets.push(c);
        this.log(`Targeted: ${cards.map(c => this.label(c)).join(", ")}.`);
        break;
      }
      case MSG.DRAW: {
        const player = r.u8(), count = r.u8();
        const deck = this.sides[player].deck;
        const drawn: string[] = [];
        for (let i = 0; i < count; i++) {
          const code = r.u32();
          const card = deck[deck.length - 1 - i];
          if (!card) throw new Error("state desync: draw from empty deck");
          if (code) card.code = code & 0x7fffffff;
          if (code & 0x80000000) card.position = POS.FACEUP_DEFENSE;
        }
        for (let i = 0; i < count; i++) {
          const card = deck.pop()!;
          if (!(card.position & POS.FACEUP)) card.position = POS.FACEDOWN_DEFENSE;
          this.add(card, player, LOCATION.HAND, 0);
          if (player !== this.self && (card.position & POS.FACEUP) && card.code) this.recordOpponentHandCard(card, card.code);
          drawn.push(player === this.self || card.position & POS.FACEUP ? this.cards.name(card.code) ?? "#" + card.code : "?");
        }
        this.log(player === this.self ? `You drew ${drawn.join(", ")}.` : `Opponent drew ${count} card(s)${drawn.some(n => n !== "?") ? ": " + drawn.join(", ") : ""}.`);
        break;
      }
      case MSG.DAMAGE: case MSG.RECOVER: case MSG.LPUPDATE: case MSG.PAY_LPCOST: {
        const player = r.u8(), amount = r.u32();
        if (player > 1) break;
        if (msg === MSG.LPUPDATE) this.lp[player] = amount;
        else this.lp[player] = Math.max(0, this.lp[player] + (msg === MSG.RECOVER ? amount : -amount));
        const verb = { [MSG.DAMAGE]: "took damage", [MSG.RECOVER]: "gained LP", [MSG.LPUPDATE]: "had LP set to", [MSG.PAY_LPCOST]: "paid LP" }[msg];
        this.log(`${this.who(player)} ${verb}: ${amount} (LP ${this.lp[player]}).`);
        break;
      }
      case MSG.EQUIP: {
        const a = this.must(r.place()), b = this.must(r.place());
        a.equipTarget = b;
        this.log(`${this.label(a)} equipped to ${this.label(b)}.`);
        break;
      }
      case MSG.UNEQUIP: { const card = this.get(...this.tuple(r.place())); if (card) this.detachEquip(card); break; }
      case MSG.CARD_TARGET: case MSG.CANCEL_TARGET: {
        const a = this.get(...this.tuple(r.place())), b = this.get(...this.tuple(r.place()));
        if (a && b) {
          if (msg === MSG.CARD_TARGET) { a.targets.add(b); b.targets.add(a); }
          else { a.targets.delete(b); b.targets.delete(a); }
        }
        break;
      }
      case MSG.ADD_COUNTER: case MSG.REMOVE_COUNTER: {
        const type = r.u16();
        const p = { controller: r.u8(), location: r.u8(), sequence: r.u8() };
        const count = r.u16();
        const card = this.get(p.controller, p.location, p.sequence);
        if (card) {
          const now = (card.counters.get(type) ?? 0) + (msg === MSG.ADD_COUNTER ? count : -count);
          if (now > 0) card.counters.set(type, now); else card.counters.delete(type);
        }
        this.log(`${this.label(card)} ${msg === MSG.ADD_COUNTER ? "gained" : "lost"} ${count} ${this.cards.counterName(type) ?? "counter"}.`);
        break;
      }
      case MSG.ATTACK: {
        const a = r.place(), d = r.place();
        const attacker = this.get(a.controller, a.location, a.sequence);
        const target = d.location ? this.get(d.controller, d.location, d.sequence) : undefined;
        this.attack = { attacker, target };
        if (attacker) this.attacks.add(attacker);
        this.timing = `Attack: ${this.label(attacker)} -> ${target ? this.label(target) : "direct"}.`;
        this.log(`${this.label(attacker)} attacks ${target ? this.label(target) : "directly"}.`);
        break;
      }
      case MSG.BATTLE: r.skip(26); break;
      case MSG.ATTACK_DISABLED: this.timing = undefined; this.log("The attack was negated."); break;
      case MSG.DAMAGE_STEP_START: case MSG.DAMAGE_STEP_END: this.timing = undefined; break;
      case MSG.MISSED_EFFECT: {
        const p = r.place(), code = r.u32();
        this.log(`${this.cards.name(code) ?? "#" + code} (${this.refOf(p)}) missed the timing.`);
        break;
      }
      case MSG.TOSS_COIN: case MSG.TOSS_DICE: {
        const player = r.u8(), count = r.u8();
        const res = Array.from({ length: count }, () => r.u8());
        this.log(`${this.who(player)} ${msg === MSG.TOSS_COIN ? "tossed coins: " + res.map(x => x ? "heads" : "tails").join(", ") : "rolled dice: " + res.join(", ")}.`);
        break;
      }
      case MSG.HAND_RES: r.u8(); break;
      case MSG.CARD_HINT: {
        r.place(); r.u8(); r.u32();
        break;
      }
      case MSG.PLAYER_HINT: r.skip(6); break;
      case MSG.MATCH_KILL: r.u32(); break;
      case MSG.CUSTOM_MSG: case MSG.AI_NAME: case MSG.SHOW_HINT: r.offset = data.length; break;
      default:
        throw new Error("unhandled 706 message " + msg);
    }
    r.end();
  }

  private tuple(p: Place): [number, number, number, number] { return [p.controller, p.location, p.sequence, p.sub]; }

  private hint(type: number, player: number, value: number) {
    const name = (code: number) => this.cards.name(code) ?? "#" + code;
    switch (type) {
      case HINT.SELECTMSG: this.selectHint = value; break;
      case HINT.EVENT: this.timing = this.cards.describe(value); break;
      case HINT.MESSAGE: {
        const text = this.cards.describe(value);
        if (text) this.log(text);
        break;
      }
      case HINT.OPSELECTED: this.log(`${this.who(player)} chose: ${this.cards.describe(value) ?? value}.`); break;
      case HINT.EFFECT: this.log(`Effect of ${name(value)}.`); break;
      case HINT.RACE: this.log(`Declared type: ${flagNames(value, RACES).join(", ")}.`); break;
      case HINT.ATTRIB: this.log(`Declared attribute: ${flagNames(value, ATTRIBUTES).join(", ")}.`); break;
      case HINT.CODE: this.log(`Declared card: ${name(value)}.`); break;
      case HINT.NUMBER: this.log(`Declared number: ${value}.`); break;
      case HINT.CARD: this.log(`Card used: ${name(value)}.`); break;
      case HINT.ZONE: break;
    }
  }

  private move(r: Reader) {
    const code = r.u32();
    const from = r.place(), to = r.place();
    const reason = r.u32();
    void reason;
    let card: Card;
    if (from.location === 0) {
      card = blank(code);
      card.position = to.sub;
      this.add(card, to.controller, to.location, to.sequence);
      this.log(`${this.label(card)} appeared.`);
      return;
    }
    if (to.location === 0) {
      card = this.remove(from.controller, from.location, from.sequence);
      if (this.self !== undefined && from.controller !== this.self && from.location === LOCATION.HAND) {
        const prev = card.confirmedCode;
        card.confirmedCode = undefined;
        this.removeOpponentConfirmed(code || prev || 0);
        this.reconcileHand(from.controller, code || prev || 0);
      }
      this.clearTargets(card);
      this.log(`${this.label(card, code || card.code)} left the field.`);
      return;
    }
    if (from.location === LOCATION.MZONE && to.location !== LOCATION.MZONE) this.attacks.delete(this.must(from));
    const before = this.describePlace(from);
    if (!(from.location & LOCATION.OVERLAY) && !(to.location & LOCATION.OVERLAY)) {
      card = this.must(from);
      const leavingOpHand = this.self !== undefined && from.controller !== this.self && from.location === LOCATION.HAND
        && (to.controller !== from.controller || to.location !== LOCATION.HAND);
      const prevConfirmed = leavingOpHand ? card.confirmedCode : undefined;
      if (leavingOpHand) card.confirmedCode = undefined;
      if (code || to.location === LOCATION.EXTRA) card.code = code || card.code;
      if ((from.location & (LOCATION.MZONE | LOCATION.SZONE)) && to.location !== from.location) card.counters.clear();
      if (to.location !== from.location) { this.clearTargets(card); this.detachEquip(card); card.q = {}; }
      this.remove(from.controller, from.location, from.sequence);
      card.position = to.sub;
      this.add(card, to.controller, to.location, to.sequence);
      if (leavingOpHand) {
        this.removeOpponentConfirmed(code || prevConfirmed || 0);
        this.reconcileHand(from.controller, code || prevConfirmed || 0);
      }
      if (this.self !== undefined && to.controller !== this.self && to.location === LOCATION.HAND
        && from.location !== LOCATION.DECK && from.location !== LOCATION.HAND && code) {
        this.recordOpponentHandCard(card, code);
      }
      if (to.location === LOCATION.MZONE && card.overlay.length) for (const m of card.overlay) m.controller = to.controller;
    } else if (!(from.location & LOCATION.OVERLAY)) {
      card = this.must(from);
      if (code) card.code = code;
      card.counters.clear(); this.clearTargets(card); this.detachEquip(card);
      const host = this.must({ controller: to.controller, location: to.location & 0x7f, sequence: to.sequence });
      this.remove(from.controller, from.location, from.sequence);
      host.overlay.push(card);
      Object.assign(card, { overlayOf: host, location: LOCATION.OVERLAY, controller: to.controller, sequence: host.overlay.length - 1 });
    } else if (!(to.location & LOCATION.OVERLAY)) {
      const host = this.must({ controller: from.controller, location: from.location & 0x7f, sequence: from.sequence });
      card = host.overlay[from.sub];
      if (!card) throw new Error("state desync: missing overlay material");
      host.overlay.splice(from.sub, 1);
      host.overlay.forEach((c, i) => c.sequence = i);
      card.overlayOf = undefined;
      if (code) card.code = code;
      card.position = to.sub;
      this.add(card, to.controller, to.location, to.sequence);
    } else {
      const host1 = this.must({ controller: from.controller, location: from.location & 0x7f, sequence: from.sequence });
      const host2 = this.must({ controller: to.controller, location: to.location & 0x7f, sequence: to.sequence });
      card = host1.overlay[from.sub];
      host1.overlay.splice(from.sub, 1);
      host1.overlay.forEach((c, i) => c.sequence = i);
      host2.overlay.push(card);
      Object.assign(card, { overlayOf: host2, controller: to.controller, sequence: host2.overlay.length - 1 });
    }
    if (from.location !== to.location || from.controller !== to.controller)
      this.log(`${this.label(card, code || card.code)} moved ${before} → ${this.describePlace(to)}.`);
  }

  private describePlace(p: Place) {
    const loc = { 1: "Deck", 2: "hand", 4: "Monster Zone", 8: "Spell & Trap Zone", 0x10: "GY", 0x20: "banished", 0x40: "Extra Deck" }[p.location & 0x7f] ?? "?";
    const whose = p.controller === this.self ? "your" : "opponent's";
    return p.location & LOCATION.OVERLAY ? `material of ${whose} ${p.sequence}` : `${whose} ${loc}`;
  }

  private updateData(player: number, location: number, r: Reader) {
    const zoneSize = ZONES[location];
    const list = zoneSize ? undefined : this.list(player, location);
    let index = 0;
    while (r.remaining) {
      const len = r.i32();
      if (len < 4) throw new Error("bad query length");
      const end = r.offset + len - 4;
      let card: Card | null | undefined;
      if (zoneSize) card = (location === LOCATION.MZONE ? this.sides[player].mzone : this.sides[player].szone)[index];
      else card = list?.[index];
      if (len > 8) {
        if (!card) throw new Error(`state desync: update for empty ${player}/${location}/${index}`);
        this.updateInfo(card, new Reader(r.data.subarray(0, end), r.offset));
      }
      r.offset = end;
      index++;
    }
    if (list && index !== list.length) throw new Error(`state desync: ${player}/${location} has ${list.length} cards, host sent ${index}`);
  }

  private updateInfo(card: Card, r: Reader) {
    const flag = r.u32();
    if (!flag) { card.q = {}; return; }
    if (flag & QUERY.CODE) {
      const code = r.u32();
      if (!code) card.q = {};
      card.code = code;
    }
    if (flag & QUERY.POSITION) card.position = (r.u32() >>> 24) & 0xff;
    if (flag & QUERY.ALIAS) card.q.alias = r.u32();
    if (flag & QUERY.TYPE) card.q.type = r.u32();
    if (flag & QUERY.LEVEL) card.q.level = r.u32();
    if (flag & QUERY.RANK) card.q.rank = r.u32();
    if (flag & QUERY.ATTRIBUTE) card.q.attribute = r.u32();
    if (flag & QUERY.RACE) card.q.race = r.u32();
    if (flag & QUERY.ATTACK) card.q.attack = r.i32();
    if (flag & QUERY.DEFENSE) card.q.defense = r.i32();
    if (flag & QUERY.BASE_ATTACK) card.q.baseAttack = r.i32();
    if (flag & QUERY.BASE_DEFENSE) card.q.baseDefense = r.i32();
    if (flag & QUERY.REASON) card.q.reason = r.u32();
    if (flag & QUERY.REASON_CARD) r.u32();
    if (flag & QUERY.EQUIP_CARD) {
      const p = r.place();
      const t = this.get(p.controller, p.location, p.sequence);
      if (t) card.equipTarget = t;
    }
    if (flag & QUERY.TARGET_CARD) {
      const n = r.i32();
      for (let i = 0; i < n; i++) {
        const p = r.place();
        const t = this.get(p.controller, p.location, p.sequence);
        if (t) { card.targets.add(t); t.targets.add(card); }
      }
    }
    if (flag & QUERY.OVERLAY_CARD) {
      const n = r.i32();
      for (let i = 0; i < n; i++) {
        const code = r.u32();
        let m = card.overlay[i];
        if (!m) {
          m = blank(code);
          Object.assign(m, { overlayOf: card, location: LOCATION.OVERLAY, controller: card.controller, sequence: i });
          card.overlay.push(m);
        }
        m.code = code;
      }
    }
    if (flag & QUERY.COUNTERS) {
      const n = r.i32();
      for (let i = 0; i < n; i++) { const t = r.u16(); card.counters.set(t, r.u16()); }
    }
    if (flag & QUERY.OWNER) card.q.owner = r.u32();
    if (flag & QUERY.STATUS) card.q.status = r.u32();
    if (flag & QUERY.LSCALE) r.u32();
    if (flag & QUERY.RSCALE) r.u32();
    if (flag & QUERY.LINK) { r.u32(); r.u32(); }
  }

  // ---- seat view -------------------------------------------------------------
  cardView(card: Card, detail = true): Record<string, unknown> {
    const code = this.visibleCode(card);
    const v: Record<string, unknown> = { ref: this.ref(card) };
    if (code) { v.name = this.cards.name(code) ?? "#" + code; v.code = code; }
    else v.name = "(hidden)";
    const onField = card.location === LOCATION.MZONE || card.location === LOCATION.SZONE;
    if (onField || card.location === LOCATION.REMOVED || card.location === LOCATION.EXTRA) {
      const pos = positionName(card.position);
      if (pos && (onField || card.position & POS.FACEDOWN))
        v.position = card.location === LOCATION.MZONE ? pos : pos.startsWith("faceup") ? "faceup" : "facedown";
    }
    if (detail && code && card.location === LOCATION.MZONE) {
      const q = card.q;
      const data = this.cards.card(code);
      const type = q.type ?? data?.type ?? 0;
      if (q.attack !== undefined) v.atk = q.attack;
      if (q.defense !== undefined) v.def = q.defense;
      if (type & TYPE.XYZ) v.rank = q.rank ?? data?.level; else if (q.level ?? data?.level) v.level = q.level ?? data?.level;
      const attr = flagNames(q.attribute ?? data?.attribute ?? 0, ATTRIBUTES)[0];
      const race = flagNames(q.race ?? data?.race ?? 0, RACES)[0];
      if (attr) v.attribute = attr;
      if (race) v.race = race;
      if (q.baseAttack !== undefined && q.attack !== undefined && q.baseAttack !== q.attack) v.base_atk = q.baseAttack;
    } else if (code && (card.location === LOCATION.GRAVE || card.location === LOCATION.REMOVED)) {
      const q = card.q;
      const data = this.cards.card(code);
      const type = q.type ?? data?.type ?? 0;
      if (type & TYPE.MONSTER) {
        const attr = flagNames(q.attribute ?? data?.attribute ?? 0, ATTRIBUTES)[0];
        const race = flagNames(q.race ?? data?.race ?? 0, RACES)[0];
        const lv = type & TYPE.XYZ ? (q.rank ?? data?.level) : (q.level ?? data?.level);
        const lvTag = lv ? `${type & TYPE.XYZ ? "R" : "Lv"}${lv}` : undefined;
        const atk = q.attack ?? data?.attack;
        const atkTag = atk !== undefined ? `ATK${atk < 0 ? "?" : atk}` : undefined;
        const parts = [attr, race, lvTag, atkTag].filter(Boolean);
        if (parts.length) v.monster = parts.join(" ");
      }
    }
    if (code && (card.location === LOCATION.MZONE || card.location === LOCATION.SZONE || card.location === LOCATION.GRAVE || card.location === LOCATION.REMOVED)
      && card.q.status !== undefined && (card.q.status & 0x1)) {
      v.disabled = true;
    }
    if (card.overlay.length) v.materials = card.overlay.map(m => this.cards.name(m.code) ?? "#" + m.code);
    if (card.counters.size) v.counters = Object.fromEntries([...card.counters].map(([t, n]) => [this.cards.counterName(t) ?? "0x" + t.toString(16), n]));
    if (card.equipTarget) v.equipped_to = this.ref(card.equipTarget);
    if (card.targets.size && onField) v.linked_to = [...card.targets].map(t => this.ref(t));
    return v;
  }

  /** Extra Deck as name counts; its order never matters to a decision. */
  private grouped(cards: Card[]) {
    const groups = new Map<number, { name: string; code: number; count: number; faceup?: boolean }>();
    for (const c of cards) {
      const code = this.visibleCode(c);
      const key = code * 2 + (c.position & POS.FACEUP ? 1 : 0);
      const g = groups.get(key) ?? { name: this.cards.name(code) ?? "#" + code, code, count: 0, ...(c.position & POS.FACEUP ? { faceup: true } : {}) };
      g.count++;
      groups.set(key, g);
    }
    return [...groups.values()];
  }

  view() {
    const self = this.self ?? 0;
    const sideView = (p: number) => {
      const s = this.sides[p];
      const mine = p === self;
      const zone = (list: (Card | null)[], n: number) => list.slice(0, n).map(c => c ? this.cardView(c) : null);
      return {
        lp: this.lp[p],
        normal_summons_declared: this.normalSummons[p],
        attacked: s.mzone.flatMap(c => c && this.attacks.has(c) ? [this.ref(c)] : []),
        hand: mine ? s.hand.map(c => this.cardView(c)) : undefined,
        hand_count: s.hand.length,
        revealed_hand: mine ? undefined : s.hand.filter(c => this.visibleCode(c)).map(c => this.cardView(c)),
        ...(!mine && this.opponentConfirmedHand.length && s.hand.length
          ? { confirmed_hand: this.opponentConfirmedHand.map(c => this.cards.name(c) ?? "#" + c) } : {}),
        monster_zones: zone(s.mzone, 5),
        spell_trap_zones: zone(s.szone, 5),
        field_zone: s.szone[5] ? this.cardView(s.szone[5]) : null,
        deck_count: s.deck.length,
        extra_count: s.extra.length,
        extra: this.grouped(mine ? s.extra : s.extra.filter(c => this.visibleCode(c))),
        graveyard: s.grave.map(c => this.cardView(c, false)),
        banished: s.removed.map(c => this.cardView(c, false)),
      };
    };
    return {
      turn: this.turn,
      turn_player: this.turnPlayer === undefined ? null : this.turnPlayer === self ? "you" : "opponent",
      phase: this.phase ?? null,
      you: sideView(self),
      opponent: sideView(1 - self),
      chain: this.chain.map((l, i) => ({
        link: i + 1, player: l.player === self ? "you" : "opponent",
        card: this.cards.name(l.code) ?? "#" + l.code,
        effect: this.cards.describe(l.desc), targets: l.targets.map(t => this.label(t)),
        ...(l.negated ? { negated: true } : {}),
      })),
    };
  }
}
