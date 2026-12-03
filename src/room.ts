export const CTOS = {
  updateDeck: 2, handResult: 3, turnResult: 4, playerInfo: 0x10, join: 0x12,
  timeConfirm: 0x15, ready: 0x22, start: 0x25,
} as const;

export const STOC = {
  game: 1, error: 2, selectHand: 3, selectTurn: 4, changeSide: 7, join: 0x12,
  type: 0x13, duelStart: 0x15, duelEnd: 0x16, time: 0x18, playerChange: 0x21,
} as const;

export interface Deck {
  main: number[];
  extra: number[];
  side: number[];
}

export function encodeDeck(deck: Deck): Buffer {
  const cards = [...deck.main, ...deck.extra, ...deck.side];
  const bytes = Buffer.alloc(8 + 4 * cards.length);
  bytes.writeUInt32LE(deck.main.length + deck.extra.length);
  bytes.writeUInt32LE(deck.side.length, 4);
  cards.forEach((id, index) => bytes.writeUInt32LE(id, 8 + 4 * index));
  return bytes;
}

function writeField(target: Buffer, offset: number, text: string) {
  if (text.length >= 20 || text.includes("\0")) throw new Error("706 text field exceeds 19 UTF-16 units or contains NUL");
  target.write(text, offset, 40, "utf16le");
}

export function playerInfo(name: string): Buffer {
  const data = Buffer.alloc(40);
  writeField(data, 0, name);
  return data;
}

export function joinRequest(version: number, password: string): Buffer {
  const data = Buffer.alloc(48);
  data.writeUInt16LE(version);
  writeField(data, 8, password);
  return data;
}

export class RoomSeat {
  seat: number | undefined;
  controller: number | undefined;
  host = false;
  joined = false;
  private lobby = false;
  private started = false;
  private ready = new Set<number>();

  receive(type: number, data: Buffer): number | undefined {
    switch (type) {
      case STOC.error:
        if (data.length !== 8) throw new Error("invalid 706 error message");
        throw new Error(`706 host error type=${data[0]} code=${data.readUInt32LE(4)}`);
      case STOC.join:
        if (data.length !== 20 || data[5] > 1) throw new Error("expected a two-player single or match room");
        this.joined = this.lobby = true;
        this.seat = this.controller = undefined;
        this.host = this.started = false;
        this.ready.clear();
        break;
      case STOC.type:
        if (data.length !== 1 || !this.joined) throw new Error("invalid room seat assignment");
        this.seat = data[0] & 0x0f;
        this.host = !!(data[0] & 0x10);
        if (this.seat > 1) throw new Error("no player seat available");
        break;
      case STOC.playerChange: {
        if (data.length !== 1) throw new Error("invalid lobby seat change");
        const pos = data[0] >> 4;
        const status = data[0] & 0xf;
        if (status === 9) this.ready.add(pos);
        else this.ready.delete(pos);
        break;
      }
      case STOC.duelStart:
      case STOC.changeSide:
      case STOC.duelEnd:
        this.lobby = false;
        this.controller = undefined;
        break;
      case STOC.game:
        if (data[0] === 4) {
          if (data.length !== 19 || data[1] > 1 || this.seat === undefined) throw new Error("invalid 706 MSG_START for player");
          this.controller = data[1];
        }
        break;
      case STOC.time:
        if (this.controller !== undefined && data.length === 4 && data[0] === this.controller) return CTOS.timeConfirm;
        break;
    }
    return undefined;
  }

  takeStart(): boolean {
    if (!this.lobby || !this.host || this.started || !this.ready.has(0) || !this.ready.has(1)) return false;
    this.started = true;
    return true;
  }
}
