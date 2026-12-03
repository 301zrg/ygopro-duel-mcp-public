// Called by probe-local-host.ps1 only after verifying ownership and the loopback listener.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { CTOS, STOC, RoomSeat, encodeDeck, joinRequest, playerInfo } from "../dist/src/room.js";
import { FrameReader, frame } from "../dist/src/wire.js";

const [portText, deckPath] = process.argv.slice(2);
const deck = { main: [], extra: [], side: [] };
let zone;
for (const raw of readFileSync(deckPath, "utf8").split(/\r?\n/)) {
  const line = raw.trim();
  if (["#main", "#extra", "!side"].includes(line)) zone = line.slice(1);
  else if (/^\d+$/.test(line) && zone) deck[zone].push(Number(line));
  else if (line && !line.startsWith("#")) throw new Error("Invalid YDK line: " + line);
}
assert.ok(deck.main.length >= 40);
const uploaded = encodeDeck(deck);
const sockets = [];
const seats = [];
const done = Promise.withResolvers();
let decision;

function firstDecision(data, controller) {
  const [kind, player] = data;
  if (kind !== 11 && kind !== 16) return;
  assert.equal(player, controller, "a decision should reach only its controller");
  if (kind === 16) {
    assert.equal(data.length, 12 + 14 * data[2], "bad SELECT_CHAIN layout");
    if (data[2] === 0) return { emptyChain: true };
    return { kind: "MSG_SELECT_CHAIN", options: data[2] };
  }
  let offset = 2;
  let cards = 0;
  for (const width of [7, 7, 7, 7, 7, 11]) {
    const count = data.readUInt8(offset);
    cards += count;
    offset += 1 + count * width;
  }
  assert.equal(data.length, offset + 3, "bad SELECT_IDLECMD layout");
  const options = cards + [...data.subarray(offset)].filter(Boolean).length;
  assert.ok(options > 0);
  return { kind: "MSG_SELECT_IDLECMD", options };
}

function connect(name) {
  const socket = createConnection({ host: "127.0.0.1", port: Number(portText) });
  sockets.push(socket);
  const seat = new RoomSeat();
  const progress = { seat, hand: false, choseTurn: false, confirmedClock: false, started: false };
  seats.push(progress);
  const reader = new FrameReader();
  const send = (type, data) => socket.write(frame(type, data));
  socket.once("connect", () => {
    send(CTOS.playerInfo, playerInfo(name));
    send(CTOS.join, joinRequest(0x1362, ""));
  });
  socket.on("error", done.reject);
  socket.on("end", () => {
    try { reader.finish(); } catch (error) { done.reject(error); }
    done.reject(new Error(name + ": disconnected before acceptance"));
  });
  let sentDeck = false;
  socket.on("data", chunk => {
    try {
      for (const {type, data} of reader.push(chunk)) {
        const immediate = seat.receive(type, data);
        if (immediate !== undefined) {
          send(immediate);
          progress.confirmedClock = true;
        }
        if (type === STOC.join) {
          assert.equal(data.readUInt32LE(0), 0x73ec4051, "expected 2011.3 banlist hash");
          assert.deepEqual([...data.subarray(4, 9)], [0, 1, 2, 0, 0], "expected checked OCG MR2 match");
          assert.equal(data.readUInt16LE(18), 600);
        }
        if (type === STOC.type && !sentDeck) {
          send(CTOS.updateDeck, uploaded);
          sentDeck = true;
        }
        if (seat.takeStart()) send(CTOS.start);
        if (type === STOC.duelStart) progress.started = true;
        if (type === STOC.selectHand) {
          progress.hand = true;
          send(CTOS.handResult, Buffer.from([seat.seat + 1]));
        }
        if (type === STOC.selectTurn) {
          progress.choseTurn = true;
          // Exercise seat/controller swapping regardless of which seat won RPS.
          send(CTOS.turnResult, Buffer.from([seat.seat === 1 ? 1 : 0]));
        }
        if (type === STOC.game) {
          const found = firstDecision(data, seat.controller);
          if (found?.emptyChain) {
            // No selectable chain exists. The only legal response is pass.
            send(1, Buffer.from([255, 255, 255, 255]));
          } else if (found) {
            decision = { ...found, roomSeat: seat.seat, controller: seat.controller };
          }
        }
      }
      if (decision && seats.length === 2 && seats.every(p => p.started && p.hand && p.seat.controller !== undefined)
          && seats.some(p => p.seat.seat === decision.roomSeat && p.confirmedClock)) {
        assert.equal(seats.filter(p => p.choseTurn).length, 1);
        assert.deepEqual(seats.map(p => p.seat.seat).sort(), [0, 1]);
        assert.ok(seats.every(p => p.seat.controller !== p.seat.seat));
        done.resolve(decision);
      }
    } catch (error) { done.reject(error); }
  });
}

const timer = setTimeout(() => done.reject(new Error("Timed out before first decision")), 15000);
try {
  connect("Probe-A");
  connect("Probe-B");
  const first = await done.promise;
  console.log(JSON.stringify({ version: "0x1362", banlist: "0x73ec4051", mode: "MR2 match",
    readySeats: 2, timeConfirmed: true, firstDecision: first }));
} finally {
  clearTimeout(timer);
  for (const socket of sockets) socket.destroy();
}
