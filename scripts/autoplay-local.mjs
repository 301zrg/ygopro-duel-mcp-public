// Start a loopback 706 host and let two autoplay seats finish a duel.
// Usage: node scripts/autoplay-local.mjs --host <exe> --resources <dir> --env <environment dir>
//          --deck <a.ydk> [--deck2 <b.ydk>] [--policy llm] [--policy2 random] [--time 0]
//          [--endpoint url] [--model name] [--log-dir dir]
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({ options: {
  host: { type: "string" }, resources: { type: "string" }, env: { type: "string" },
  deck: { type: "string" }, deck2: { type: "string" }, policy: { type: "string", default: "llm" }, policy2: { type: "string", default: "random" },
  endpoint: { type: "string", default: "http://127.0.0.1:11434/v1" }, model: { type: "string", default: "qwen3:8b" },
  time: { type: "string", default: "0" }, "log-dir": { type: "string" },
} });

const host = spawn(resolve(values.host), ["0", "0", "0", "0", "2", "F", "F", "8000", "5", "1", values.time, "0"],
  { cwd: resolve(values.resources), stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
const port = await new Promise((ok, fail) => {
  let text = "";
  host.stdout.on("data", c => { text += c; const m = /^(\d+)\r?\n/.exec(text); if (m) ok(Number(m[1])); });
  host.once("exit", code => fail(new Error("host exited " + code)));
  setTimeout(() => fail(new Error("host did not report a port")), 10000);
});

function seat(i, deck, policy) {
  const args = [join(root, "dist/src/autoplay.js"), "--deck", resolve(deck), "--env", resolve(values.env), "--port", String(port),
    "--policy", policy, "--endpoint", values.endpoint, "--model", values.model, "--name", `[AI] ${policy}${i}`];
  if (values["log-dir"]) args.push("--log", join(resolve(values["log-dir"]), `seat${i}-${policy}.jsonl`));
  const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", c => out += c);
  return new Promise(ok => child.once("exit", code => ok({ seat: i, policy, code, summary: out.trim() })));
}

try {
  const results = await Promise.all([seat(0, values.deck, values.policy), seat(1, values.deck2 ?? values.deck, values.policy2)]);
  for (const r of results) console.log(JSON.stringify(r));
} finally {
  host.kill();
}
