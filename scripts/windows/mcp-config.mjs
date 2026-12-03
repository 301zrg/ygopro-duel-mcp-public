import { writeFileSync } from "node:fs";
import { join } from "node:path";

const base = import.meta.dirname;
const command = join(base, "node.exe");
const args = [join(base, "dist", "src", "mcp.js")];
const server = { command, args };
writeFileSync(join(base, "mcp-config.json"), JSON.stringify({ mcpServers: { "ygopro-duel": server } }, null, 2) + "\n");
writeFileSync(join(base, "codex-config.toml"), [
  "[mcp_servers.ygopro-duel]", `command = ${JSON.stringify(command)}`, `args = ${JSON.stringify(args)}`, "",
].join("\n"));
console.log("Created mcp-config.json and codex-config.toml in the extracted folder.");
