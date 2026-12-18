import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("stdio rejects oversized collections before element validation and stays usable", async t => {
  const client = new Client({ name: "input-test", version: "1" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../src/mcp.js", import.meta.url)), "--no-default-env"],
  }));
  const { tools } = await client.listTools();
  const submit = tools.find(tool => tool.name === "submit_decision")!;
  assert.match(JSON.stringify(submit.inputSchema), /"maxItems":65535/);
  for (const [name, args] of [
    ["set_deck", { main: Array(61).fill(null) }],
    ["set_deck", { main: [], extra: Array(16).fill(null) }],
    ["set_deck", { main: [], side: Array(16).fill(null) }],
    ["submit_decision", { prompt_id: "unused", answer: Array(65536).fill("0") }],
  ] as const) {
    const reply = await client.callTool({ name, arguments: args });
    assert.equal(reply.isError, true);
    const text = JSON.stringify(reply.content);
    assert.match(text, name === "submit_decision" ? /invalid input at answer/i : /too_big|too big|too many|at most/i);
    assert.ok(text.length < 2048, "oversized arrays should produce a bounded diagnostic");
  }
  const left = await client.callTool({ name: "leave_room", arguments: {} });
  assert.deepEqual(left.structuredContent, { status: "left" });
});
