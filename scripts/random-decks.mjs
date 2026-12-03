// Writes random legal OCG 1103 decks for regression play.
// Usage: node scripts/random-decks.mjs --cards <cards.cdb> --lflist <lflist.conf> --out <dir> [--count N] [--seed N]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  cards: { type: "string" }, lflist: { type: "string" }, out: { type: "string" },
  count: { type: "string", default: "10" }, seed: { type: "string", default: "1" },
} });
let seed = Number(values.seed) || 1;
const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;

const limits = new Map();
let first = true;
for (const line of readFileSync(values.lflist, "utf8").split(/\r?\n/)) {
  if (line.startsWith("!")) { if (!first) break; first = false; continue; }
  const m = /^(\d+) (\d)/.exec(line);
  if (m) limits.set(Number(m[1]), Number(m[2]));
}
const db = new DatabaseSync(values.cards, { readOnly: true });
const rows = db.prepare("SELECT id, ot, alias, type FROM datas").all()
  .filter(r => (r.ot & 1) && !(r.type & 0x4000) && !r.alias);
const EXTRA = 0x40 | 0x2000 | 0x800000;
const main = rows.filter(r => !(r.type & EXTRA)), extra = rows.filter(r => r.type & EXTRA);

function fill(pool, size, used) {
  const picked = [];
  for (let guard = 0; picked.length < size && guard < 10000; guard++) {
    const c = pool[Math.floor(random() * pool.length)];
    const limit = limits.get(c.id) ?? 3, n = used.get(c.id) ?? 0;
    if (n >= limit) continue;
    const copies = Math.min(limit - n, 1 + Math.floor(random() * 3), size - picked.length);
    for (let i = 0; i < copies; i++) picked.push(c.id);
    used.set(c.id, n + copies);
  }
  return picked;
}

mkdirSync(values.out, { recursive: true });
for (let i = 0; i < Number(values.count); i++) {
  const used = new Map();
  const text = ["#created by random-decks", "#main", ...fill(main, 40, used), "#extra", ...fill(extra, 15, used),
    "!side", ...fill(main, 10, used), ...fill(extra, 5, used), ""].join("\n");
  writeFileSync(join(values.out, `random-${values.seed}-${i}.ydk`), text);
}
console.log(`wrote ${values.count} decks to ${values.out}`);
