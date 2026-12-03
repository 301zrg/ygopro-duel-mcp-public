import assert from "node:assert/strict";
import test from "node:test";
import { FrameReader, frame } from "../src/wire.js";
import { RoomSeat, encodeDeck } from "../src/room.js";

test("frames survive split headers, split payloads and coalesced writes", () => {
  const stream = Buffer.concat([frame(1, Buffer.from([4, 5])), frame(0x15)]);
  for (let split = 0; split <= stream.length; split++) {
    const reader = new FrameReader();
    assert.deepEqual([...reader.push(stream.subarray(0, split)), ...reader.push(stream.subarray(split))],
      [{ type: 1, data: Buffer.from([4, 5]) }, { type: 0x15, data: Buffer.alloc(0) }]);
    reader.finish();
  }
  const broken = new FrameReader();
  broken.push(Buffer.from([3, 0, 1]));
  assert.throws(() => broken.finish(), /incomplete/);
  assert.throws(() => new FrameReader().push(Buffer.from([0, 0])), /empty/);
});

test("only the host with both seats ready can start", () => {
  for (const [seat, expected] of [[0x10, 1], [1, 0]]) {
    const room = new RoomSeat();
    room.receive(0x12, Buffer.alloc(20));
    room.receive(0x13, Buffer.from([seat]));
    room.receive(0x21, Buffer.from([0x19]));
    assert.equal(room.takeStart(), false);
    room.receive(0x21, Buffer.from([0x09]));
    assert.equal(Number(room.takeStart()), expected);
    assert.equal(room.takeStart(), false);
  }
});

test("timer follows MSG_START even when room seat and controller differ", () => {
  const room = new RoomSeat();
  room.receive(0x12, Buffer.alloc(20));
  room.receive(0x13, Buffer.from([0x10]));
  assert.equal(room.receive(0x18, Buffer.from([0,0,20,0])), undefined);
  const start = Buffer.alloc(19); start[0] = 4; start[1] = 1;
  room.receive(1, start);
  assert.equal(room.receive(0x18, Buffer.from([0,0,20,0])), undefined);
  assert.equal(room.receive(0x18, Buffer.from([1])), undefined);
  assert.equal(room.receive(0x18, Buffer.from([1,0,20,0])), 0x15);
  room.receive(7, Buffer.alloc(0));
  assert.equal(room.receive(0x18, Buffer.from([1,0,20,0])), undefined);
});

test("deck payload combines main and extra and preserves exact side IDs", () => {
  const b = encodeDeck({main: [1,2], extra:[3], side:[4]});
  assert.deepEqual(Array.from({ length: 6 }, (_, i) => b.readUInt32LE(i * 4)), [3, 1, 1, 2, 3, 4]);
});

test("reports host version errors and refuses observer seats", () => {
  const room = new RoomSeat();
  const error = Buffer.alloc(8);
  error[0] = 4;
  error.writeUInt32LE(0x1362, 4);
  assert.throws(() => room.receive(2, error), /type=4 code=4962/);
  room.receive(0x12, Buffer.alloc(20));
  assert.throws(() => room.receive(0x13, Buffer.from([7])), /no player seat/);
});

test("a player leaving or clearing ready prevents an early start", () => {
  for (const status of [0x1a, 0x1b]) {
    const room = new RoomSeat();
    room.receive(0x12, Buffer.alloc(20));
    room.receive(0x13, Buffer.from([0x10]));
    room.receive(0x21, Buffer.from([0x19]));
    room.receive(0x21, Buffer.from([status]));
    room.receive(0x21, Buffer.from([0x09]));
    assert.equal(room.takeStart(), false);
  }
});
