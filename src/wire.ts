import { Buffer } from "node:buffer";

export interface Packet {
  type: number;
  data: Buffer;
}

export function frame(type: number, data: Buffer = Buffer.alloc(0)): Buffer {
  if (data.length > 0xfffe) throw new RangeError("payload exceeds a 706 frame");
  const packet = Buffer.allocUnsafe(3 + data.length);
  packet.writeUInt16LE(1 + data.length);
  packet.writeUInt8(type, 2);
  data.copy(packet, 3);
  return packet;
}

// TCP may split the two-byte header or merge any number of protocol frames.
export class FrameReader {
  private header = Buffer.alloc(2);
  private headerSize = 0;
  private body: Buffer | undefined;
  private bodySize = 0;

  push(chunk: Buffer): Packet[] {
    const packets: Packet[] = [];
    let offset = 0;
    while (offset < chunk.length) {
      if (!this.body) {
        const count = chunk.copy(this.header, this.headerSize, offset, offset + 2 - this.headerSize);
        offset += count;
        this.headerSize += count;
        if (this.headerSize < 2) break;
        const size = this.header.readUInt16LE();
        if (size === 0) throw new Error("empty 706 frame");
        this.body = Buffer.allocUnsafe(size);
        this.bodySize = 0;
        this.headerSize = 0;
      }
      const count = chunk.copy(this.body, this.bodySize, offset);
      offset += count;
      this.bodySize += count;
      if (this.bodySize === this.body.length) {
        packets.push({ type: this.body[0], data: this.body.subarray(1) });
        this.body = undefined;
      }
    }
    return packets;
  }

  finish(): void {
    if (this.headerSize || this.body) throw new Error("incomplete 706 frame at end of stream");
  }
}
