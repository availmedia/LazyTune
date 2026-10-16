// MSP (MultiWii Serial Protocol) framing, as implemented by Betaflight firmware
// (src/main/msp/msp_serial.c, msp_protocol.h).
//
//   v1:        '$' 'M' dir size cmd payload checksum            (checksum = XOR of size, cmd, payload)
//   v1 jumbo:  '$' 'M' dir 255 cmd sizeLo sizeHi payload checksum
//   v2 native: '$' 'X' dir flags cmdLo cmdHi sizeLo sizeHi payload crc8   (CRC-8/DVB-S2 over flags..payload)
//
// dir is '<' to the flight controller, '>' from it, '!' for an error reply.
// This app only ever sends v2 requests; the parser understands v1 too because some
// firmware paths answer in v1.

export const MSP = {
  API_VERSION: 1,
  FC_VARIANT: 2,
  FC_VERSION: 3,
  BOARD_INFO: 4,
  NAME: 10,
  DATAFLASH_SUMMARY: 70,
  DATAFLASH_READ: 71,
  DATAFLASH_ERASE: 72, // never sent by this app, listed so tests can prove it
};

// Read-only commands. Anything else is refused before it reaches the wire, so the app cannot
// change settings, erase the flash or reboot the flight controller.
export const READ_ONLY_COMMANDS = new Set([
  MSP.API_VERSION,
  MSP.FC_VARIANT,
  MSP.FC_VERSION,
  MSP.BOARD_INFO,
  MSP.NAME,
  MSP.DATAFLASH_SUMMARY,
  MSP.DATAFLASH_READ,
]);

/** CRC-8/DVB-S2 (polynomial 0xD5), as crc8_dvb_s2 in Betaflight common/crc.c. */
export function crc8DvbS2(crc, byte) {
  crc ^= byte;
  for (let i = 0; i < 8; i++) crc = crc & 0x80 ? ((crc << 1) ^ 0xd5) & 0xff : (crc << 1) & 0xff;
  return crc;
}

export function crc8Buf(bytes, start = 0, end = bytes.length, crc = 0) {
  for (let i = start; i < end; i++) crc = crc8DvbS2(crc, bytes[i]);
  return crc;
}

/** Builds an MSP v2 frame. direction '<' for requests. */
export function encodeV2(cmd, payload = new Uint8Array(0), direction = '<', flags = 0) {
  const size = payload.length;
  const frame = new Uint8Array(9 + size);
  frame[0] = 0x24; // $
  frame[1] = 0x58; // X
  frame[2] = direction.charCodeAt(0);
  frame[3] = flags;
  frame[4] = cmd & 0xff;
  frame[5] = (cmd >> 8) & 0xff;
  frame[6] = size & 0xff;
  frame[7] = (size >> 8) & 0xff;
  frame.set(payload, 8);
  frame[8 + size] = crc8Buf(frame, 3, 8 + size);
  return frame;
}

/** Builds an MSP v1 frame (jumbo when payload >= 255). Used by the test flight controller. */
export function encodeV1(cmd, payload = new Uint8Array(0), direction = '>') {
  const size = payload.length;
  const jumbo = size >= 255;
  const header = jumbo ? [0x24, 0x4d, direction.charCodeAt(0), 255, cmd & 0xff, size & 0xff, (size >> 8) & 0xff] : [0x24, 0x4d, direction.charCodeAt(0), size, cmd & 0xff];
  const frame = new Uint8Array(header.length + size + 1);
  frame.set(header, 0);
  frame.set(payload, header.length);
  let checksum = 0;
  for (let i = 3; i < header.length + size; i++) checksum ^= frame[i];
  frame[frame.length - 1] = checksum;
  return frame;
}

const MAX_PAYLOAD = 65535;

/**
 * Incremental parser. Feed it whatever bytes arrive (USB packets split frames anywhere)
 * and it calls onFrame({ version, cmd, flags, direction, error, payload }) for good frames and
 * onBadFrame({ reason, cmd }) for checksum failures.
 */
export class MspParser {
  constructor(onFrame, onBadFrame = () => {}) {
    this.onFrame = onFrame;
    this.onBadFrame = onBadFrame;
    this.reset();
  }

  reset() {
    this.state = 'idle';
    this.buf = [];
  }

  push(bytes) {
    for (let i = 0; i < bytes.length; i++) this.pushByte(bytes[i]);
  }

  pushByte(b) {
    switch (this.state) {
      case 'idle':
        if (b === 0x24) this.state = 'proto';
        return;
      case 'proto':
        if (b === 0x4d) this.version = 1;
        else if (b === 0x58) this.version = 2;
        else {
          this.state = b === 0x24 ? 'proto' : 'idle';
          return;
        }
        this.state = 'dir';
        return;
      case 'dir':
        if (b !== 0x3e && b !== 0x21 && b !== 0x3c) {
          this.state = b === 0x24 ? 'proto' : 'idle';
          return;
        }
        this.direction = String.fromCharCode(b);
        this.header = [];
        this.state = 'header';
        return;
      case 'header': {
        this.header.push(b);
        if (this.version === 1) {
          if (this.header.length === 2) {
            if (this.header[0] === 255) return; // jumbo: two more size bytes follow
            this.size = this.header[0];
            this.cmd = this.header[1];
            this.flags = 0;
            this.startPayload();
          } else if (this.header.length === 4) {
            this.size = this.header[2] | (this.header[3] << 8);
            this.cmd = this.header[1];
            this.flags = 0;
            this.startPayload();
          }
        } else if (this.header.length === 5) {
          this.flags = this.header[0];
          this.cmd = this.header[1] | (this.header[2] << 8);
          this.size = this.header[3] | (this.header[4] << 8);
          this.startPayload();
        }
        return;
      }
      case 'payload':
        this.payload[this.received++] = b;
        if (this.received === this.size) this.state = 'checksum';
        return;
      case 'checksum':
        this.finish(b);
        this.state = 'idle';
        return;
      default:
        this.state = 'idle';
    }
  }

  startPayload() {
    if (this.size > MAX_PAYLOAD) {
      this.state = 'idle';
      return;
    }
    this.payload = new Uint8Array(this.size);
    this.received = 0;
    this.state = this.size === 0 ? 'checksum' : 'payload';
  }

  finish(check) {
    let expected;
    if (this.version === 1) {
      expected = 0;
      for (const h of this.header) expected ^= h;
      for (let i = 0; i < this.size; i++) expected ^= this.payload[i];
    } else {
      expected = crc8Buf(this.header);
      expected = crc8Buf(this.payload, 0, this.size, expected);
    }
    if (expected !== check) {
      this.onBadFrame({ reason: 'checksum', cmd: this.cmd });
      return;
    }
    this.onFrame({
      version: this.version,
      cmd: this.cmd,
      flags: this.flags,
      direction: this.direction,
      error: this.direction === '!',
      payload: this.payload,
    });
  }
}

/** Little helpers for reading MSP payloads. */
export class Reader {
  constructor(bytes) {
    this.b = bytes;
    this.pos = 0;
  }
  remaining() {
    return this.b.length - this.pos;
  }
  u8() {
    if (this.pos + 1 > this.b.length) throw new Error('MSP reply shorter than expected');
    return this.b[this.pos++];
  }
  u16() {
    return this.u8() | (this.u8() << 8);
  }
  u32() {
    return (this.u8() | (this.u8() << 8) | (this.u8() << 16) | (this.u8() << 24)) >>> 0;
  }
  ascii(n) {
    let s = '';
    for (let i = 0; i < n && this.remaining(); i++) s += String.fromCharCode(this.u8());
    return s;
  }
  rest() {
    const out = this.b.subarray(this.pos);
    this.pos = this.b.length;
    return out;
  }
}
