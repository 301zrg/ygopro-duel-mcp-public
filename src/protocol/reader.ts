// Bounds-checked little-endian reader for one 706 game message.
export class Reader {
  offset = 0;
  constructor(readonly data: Buffer, start = 0) { this.offset = start; }

  private need(n: number) {
    if (this.offset + n > this.data.length)
      throw new Error(`truncated 706 message ${this.data[0]} at ${this.offset}+${n}/${this.data.length}`);
  }
  u8() { this.need(1); return this.data.readUInt8(this.offset++); }
  u16() { this.need(2); const v = this.data.readUInt16LE(this.offset); this.offset += 2; return v; }
  u32() { this.need(4); const v = this.data.readUInt32LE(this.offset); this.offset += 4; return v; }
  i32() { this.need(4); const v = this.data.readInt32LE(this.offset); this.offset += 4; return v; }
  skip(n: number) { this.need(n); this.offset += n; }
  get remaining() { return this.data.length - this.offset; }
  /** Reads controller, location, sequence and position/overlay index. */
  place() { return { controller: this.u8(), location: this.u8(), sequence: this.u8(), sub: this.u8() }; }
  end() {
    if (this.offset !== this.data.length)
      throw new Error(`706 message ${this.data[0]} has ${this.data.length - this.offset} unexpected bytes`);
  }
}

export type Place = ReturnType<Reader["place"]>;
