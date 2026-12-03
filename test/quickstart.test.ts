import assert from "node:assert/strict";
import test from "node:test";
import { resolveRoom } from "../src/defaults.js";

test("a named room without a host or port uses the community server", () => {
  assert.deepEqual(resolveRoom({ room: "test-room" }), {
    host: "121.4.34.71", port: 7911, room: "test-room",
  });
});

test("an explicit port alone keeps the existing local-room behavior", () => {
  assert.deepEqual(resolveRoom({ port: 9123 }), { host: "127.0.0.1", port: 9123, room: "" });
});

test("community server matchmaking shortcuts are rejected before connecting", () => {
  for (const room of ["", "s", "M", "t", "Tt", "AI-test"]) {
    assert.throws(() => resolveRoom({ room }), /named ordinary room/);
  }
  assert.throws(() => resolveRoom({ host: "121.4.34.71", port: 7911, room: "tt" }), /named ordinary room/);
});
