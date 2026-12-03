import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ATTRIBUTES, RACES, TYPE, TYPE_NAMES, flagNames } from "./protocol/constants.js";

export interface CardData {
  code: number;
  ot: number;
  alias: number;
  setcode: bigint;
  type: number;
  attack: number;
  defense: number;
  level: number;
  race: number;
  attribute: number;
  name: string;
  text: string;
  strings: string[];
}

/** Card text and system strings of one environment (cdb plus strings.conf). */
export class CardLibrary {
  private cache = new Map<number, CardData | null>();
  private system = new Map<number, string>();
  private victory = new Map<number, string>();
  private counter = new Map<number, string>();
  private db?: DatabaseSync;
  private byName?: Map<string, number>;

  constructor(cdbPath?: string, stringsPath?: string) {
    if (cdbPath) this.db = new DatabaseSync(cdbPath, { readOnly: true });
    const strings = stringsPath ?? (cdbPath ? join(dirname(cdbPath), "strings.conf") : undefined);
    if (strings && existsSync(strings)) this.loadStrings(readFileSync(strings, "utf8"));
  }

  private loadStrings(text: string) {
    for (const line of text.split(/\r?\n/)) {
      const m = /^!(system|victory|counter) (0x[0-9a-fA-F]+|\d+) (.*)$/.exec(line);
      if (!m) continue;
      const key = Number(m[2]);
      ({ system: this.system, victory: this.victory, counter: this.counter })[m[1] as "system"].set(key, m[3].trim());
    }
  }

  close() { this.db?.close(); }

  card(code: number): CardData | undefined {
    if (!code || !this.db) return undefined;
    let hit = this.cache.get(code);
    if (hit === undefined) {
      const row = this.db.prepare(`SELECT d.id, d.ot, d.alias, d.setcode, d.type, d.atk, d.def, d.level, d.race, d.attribute,
        t.name, t.desc, ${Array.from({ length: 16 }, (_, i) => "t.str" + (i + 1)).join(", ")}
        FROM datas d JOIN texts t ON t.id = d.id WHERE d.id = ?`).get(code) as Record<string, unknown> | undefined;
      hit = row ? {
        code, ot: Number(row.ot), alias: Number(row.alias), setcode: BigInt(row.setcode as number), type: Number(row.type),
        attack: Number(row.atk), defense: Number(row.def), level: Number(row.level) & 0xff, race: Number(row.race),
        attribute: Number(row.attribute), name: String(row.name), text: String(row.desc ?? "").replaceAll(String.fromCharCode(13), ""),
        strings: Array.from({ length: 16 }, (_, i) => String(row["str" + (i + 1)] ?? "")),
      } : null;
      this.cache.set(code, hit);
    }
    return hit ?? undefined;
  }

  name(code: number): string | undefined { return this.card(code)?.name; }

  /** Finds a card by exact code or exact name; used for card declarations. */
  find(query: string): CardData | undefined {
    if (/^\d+$/.test(query.trim())) return this.card(Number(query));
    if (!this.db) return undefined;
    if (!this.byName) {
      this.byName = new Map();
      for (const row of this.db.prepare("SELECT id, name FROM texts").all() as { id: number; name: string }[])
        if (!this.byName.has(row.name)) this.byName.set(row.name, Number(row.id));
    }
    const code = this.byName.get(query.trim());
    return code ? this.card(code) : undefined;
  }

  /** All cards, for declaration filters. */
  *all(): Generator<CardData> {
    if (!this.db) return;
    for (const row of this.db.prepare("SELECT id FROM datas").all() as { id: number }[]) {
      const c = this.card(Number(row.id));
      if (c) yield c;
    }
  }

  /** Text search over names and card text, with simple filters; for deck building. */
  search(q: { text?: string; type?: string; attribute?: string; race?: string; level?: number; limit?: number }): CardData[] {
    const want = q.text?.trim().toLowerCase();
    const typeBit = q.type ? TYPE_NAMES.find(([, n]) => n === q.type!.toLowerCase())?.[0] : undefined;
    const attr = q.attribute ? ATTRIBUTES.findIndex(a => a.toLowerCase() === q.attribute!.toLowerCase()) : -1;
    const race = q.race ? RACES.findIndex(r => r.toLowerCase() === q.race!.toLowerCase()) : -1;
    const out: CardData[] = [];
    for (const c of this.all()) {
      if (c.alias && Math.abs(c.alias - c.code) < 20) continue;
      if (want && !c.name.toLowerCase().includes(want) && !c.text.toLowerCase().includes(want)) continue;
      if (q.type && !(typeBit && c.type & typeBit)) continue;
      if (q.attribute && !(attr >= 0 && c.attribute & (1 << attr))) continue;
      if (q.race && !(race >= 0 && c.race & (1 << race))) continue;
      if (q.level !== undefined && c.level !== q.level) continue;
      out.push(c);
      if (out.length >= (q.limit ?? 30)) break;
    }
    return out;
  }

  sys(id: number): string | undefined { return this.system.get(id); }
  victoryText(reason: number) { return this.victory.get(reason); }
  counterName(type: number) { return this.counter.get(type) ?? this.counter.get(type & 0xffff); }

  /** Text of an effect or prompt description: system string below 10000, else card string code*16+index. */
  describe(desc: number): string | undefined {
    if (!desc) return undefined;
    if (desc < 10000) return this.sys(desc);
    const card = this.card(Math.floor(desc / 16));
    const text = card?.strings[desc % 16];
    return text || (card ? `${card.name} effect ${desc % 16}` : undefined);
  }
}

/** Fills 706 string templates (%ls, %d) in order. */
export function fmt(template: string, ...args: (string | number)[]) {
  let i = 0;
  return template.replace(/%l?[sd]/g, () => String(args[i++] ?? ""));
}

export function typeList(type: number): string[] {
  return TYPE_NAMES.filter(([bit]) => type & bit).map(([, name]) => name);
}

/** Static facts about a card, for card_text and first sightings. */
export function cardSheet(c: CardData) {
  const monster = !!(c.type & TYPE.MONSTER);
  return {
    code: c.code, name: c.name, types: typeList(c.type),
    ...(monster ? {
      attribute: flagNames(c.attribute, ATTRIBUTES)[0], race: flagNames(c.race, RACES)[0],
      [c.type & TYPE.XYZ ? "rank" : "level"]: c.level,
      atk: c.attack < 0 ? "?" : c.attack, def: c.defense < 0 ? "?" : c.defense,
    } : {}),
    ...(c.alias ? { alias_of: c.alias } : {}),
    text: c.text,
  };
}
