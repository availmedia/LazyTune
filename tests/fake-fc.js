// Test double: a Betaflight flight controller on a Web Serial port.
// Answers MSP v2 requests the way firmware msp.c does (dataflash summary and read replies use
// the same layouts as serializeDataflashSummaryReply / serializeDataflashReadReply).

import { encodeV1, encodeV2, crc8Buf, MSP } from '../js/serial/msp.js';

export class FakeFlightController {
  constructor({
    flash = new Uint8Array(0),
    totalSize = 16 * 1024 * 1024,
    maxChunk = 4096,
    craftName = 'TESTQUAD',
    versionBytes = [4, 5, 1],
    flashSupported = true,
    flashReady = true,
    replyInV1 = false,
    faults = {},
    fragment = true,
    openError = null,
    seed = 1,
    cli = null, // a FakeCli, for write tests
  } = {}) {
    Object.assign(this, { flash, totalSize, maxChunk, craftName, versionBytes, flashSupported, flashReady, replyInV1, faults, fragment, openError, cli });
    this.cliMode = false;
    this.bootloaderTriggered = false;
    this.received = []; // command ids, in order
    this.requestCount = 0;
    this.readRequests = 0;
    this.isOpen = false;
    this.rx = [];
    let s = seed;
    this.rand = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  }

  async open() {
    if (this.openError) throw this.openError;
    if (this.isOpen) throw new DOMException('The port is already open.', 'InvalidStateError');
    this.isOpen = true;
    this.cliMode = false;
    this.rx = [];
    this.readable = new ReadableStream({
      start: (controller) => {
        this.controller = controller;
      },
    });
    this.writable = new WritableStream({ write: (chunk) => this.onBytes(chunk) });
  }

  async close() {
    this.isOpen = false;
    try {
      this.controller.close();
    } catch {
      /* already closed */
    }
  }

  unplug() {
    this.controller.error(new DOMException('The device has been lost.', 'NetworkError'));
  }

  onBytes(chunk) {
    if (this.cliMode) {
      this.onCliBytes(chunk);
      return;
    }
    for (const b of chunk) {
      if (this.rx.length === 0 && b !== 0x24) {
        // Byte outside an MSP frame: what msp_serial.c evaluates as non-MSP data.
        if (b === 0x52) this.bootloaderTriggered = true; // 'R' = reboot to bootloader
        if (b === 0x23 && this.cli) {
          // '#': enter the CLI after the 100 ms guard time.
          clearTimeout(this.cliTimer);
          this.cliTimer = setTimeout(() => this.enterCli(), 110);
        }
        continue;
      }
      this.rx.push(b);
    }
    // Parse complete v2 requests: $ X < flags cmd16 size16 payload crc
    for (;;) {
      const start = this.rx.indexOf(0x24);
      if (start < 0) {
        this.rx.length = 0;
        return;
      }
      if (start > 0) this.rx.splice(0, start);
      if (this.rx.length < 9) return;
      if (this.rx[1] !== 0x58 || this.rx[2] !== 0x3c) {
        this.rx.shift();
        continue;
      }
      const size = this.rx[6] | (this.rx[7] << 8);
      if (this.rx.length < 9 + size) return;
      const frame = Uint8Array.from(this.rx.splice(0, 9 + size));
      if (crc8Buf(frame, 3, 8 + size) !== frame[8 + size]) continue; // bad request, ignore like firmware
      const cmd = frame[4] | (frame[5] << 8);
      this.handle(cmd, frame.subarray(8, 8 + size));
    }
  }

  // ---------------------------------------------------------------- CLI

  enterCli() {
    if (!this.isOpen) return;
    this.cliMode = true;
    this.cliEntered = (this.cliEntered ?? 0) + 1;
    this.lineBuf = '';
    this.sendText("\r\nEntering CLI Mode, type 'exit' to reboot, or 'help'\r\n\r\n# ");
  }

  onCliBytes(chunk) {
    for (const b of chunk) {
      const c = String.fromCharCode(b);
      if (c === '\n' || c === '\r') {
        if (!this.lineBuf) continue;
        const line = this.lineBuf.replace(/#.*$/, '').trim();
        this.lineBuf = '';
        this.sendText('\r\n');
        if (!line) {
          this.sendText('\r\n# ');
          continue;
        }
        const res = this.cli.exec(line);
        if (res.unplug) {
          this.unplug();
          return;
        }
        // Real boards often reboot before the "saving" reply leaves USB.
        const lostReply = res.reboot === 'save' && this.cli.faults.dropSaveReply;
        if (res.out && !lostReply) this.sendText(`${res.out.replace(/\r?\n/g, '\r\n')}\r\n`);
        if (res.reboot) {
          this.reboot();
          return;
        }
        this.sendText('\r\n# ');
      } else if (b >= 32 && b <= 126) {
        this.lineBuf += c;
        this.sendText(c); // interactive echo
      }
    }
  }

  sendText(s) {
    this.send(Uint8Array.from([...s].map((ch) => ch.charCodeAt(0))));
  }

  /** Board reboot: the USB port drops and the config is reloaded from "EEPROM". */
  reboot() {
    this.cliMode = false;
    this.reboots = (this.reboots ?? 0) + 1;
    this.cli.boot();
    // The port drops a moment later (after the last bytes went out). Only this connection.
    const ctrl = this.controller;
    setTimeout(() => {
      if (this.controller === ctrl) this.isOpen = false;
      try {
        ctrl.close();
      } catch {
        /* closed */
      }
    }, 20);
  }

  handle(cmd, payload) {
    this.received.push(cmd);
    this.requestCount++;
    let reply;
    switch (cmd) {
      case MSP.API_VERSION:
        reply = [0, 1, 46];
        break;
      case MSP.FC_VARIANT:
        reply = [...'BTFL'].map((c) => c.charCodeAt(0));
        break;
      case MSP.FC_VERSION:
        reply = this.versionBytes;
        break;
      case MSP.BOARD_INFO:
        reply = [...'S7X2'].map((c) => c.charCodeAt(0)).concat([0, 0, 0]);
        break;
      case MSP.NAME: {
        const n = this.cli ? (this.cli.ram.master.get('name') === '-' ? '' : this.cli.ram.master.get('name')) : this.craftName;
        reply = [...n].map((c) => c.charCodeAt(0));
        break;
      }
      case MSP.DATAFLASH_SUMMARY: {
        const flags = (this.flashSupported ? 2 : 0) | (this.flashReady ? 1 : 0);
        reply = [flags, ...u32(this.flashSupported ? 4096 : 0), ...u32(this.flashSupported ? this.totalSize : 0), ...u32(this.flashSupported ? this.flash.length : 0)];
        break;
      }
      case MSP.DATAFLASH_READ: {
        this.readRequests++;
        const address = (payload[0] | (payload[1] << 8) | (payload[2] << 16) | (payload[3] << 24)) >>> 0;
        const want = payload[4] | (payload[5] << 8);
        // Firmware clamps to its buffer and to the end of the volume.
        const len = Math.max(0, Math.min(want, this.maxChunk, this.flash.length - address));
        const n = this.readRequests;
        if (this.faults.dropEvery && n % this.faults.dropEvery === 0) return; // no reply at all
        const replyAddress = this.faults.wrongAddressEvery && n % this.faults.wrongAddressEvery === 0 ? address + 4096 : address;
        reply = [...u32(replyAddress), len & 0xff, len >> 8, 0, ...this.flash.subarray(address, address + len)];
        if (this.faults.crcEvery && n % this.faults.crcEvery === 0) {
          const frame = encodeV2(cmd, Uint8Array.from(reply), '>');
          frame[frame.length - 1] ^= 0xff; // corrupt the CRC
          this.send(frame);
          return;
        }
        break;
      }
      case MSP.DATAFLASH_ERASE:
        // The real firmware would erase here. The app must never send it.
        this.erased = true;
        reply = [];
        break;
      default:
        this.send(encodeV2(cmd, new Uint8Array(0), '!'));
        return;
    }
    const bytes = Uint8Array.from(reply);
    this.send(this.replyInV1 ? encodeV1(cmd, bytes, '>') : encodeV2(cmd, bytes, '>'));
  }

  send(frame) {
    if (!this.isOpen) return;
    // Real USB delivers replies in packets of up to 64 bytes, split anywhere.
    queueMicrotask(() => {
      if (!this.fragment) {
        this.controller.enqueue(frame);
        return;
      }
      let i = 0;
      while (i < frame.length) {
        const n = 1 + Math.floor(this.rand() * 64);
        this.controller.enqueue(frame.slice(i, i + n));
        i += n;
      }
    });
  }
}

function u32(v) {
  return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
}
