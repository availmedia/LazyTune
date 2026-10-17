// Read-only connection to a Betaflight flight controller over Web Serial (Chrome / Edge).
//
// What it does: identify the board, read the dataflash summary and download the blackbox
// flash. What it never does: write settings, erase the flash, reboot or enter mass storage.
// Every outgoing command goes through READ_ONLY_COMMANDS.

import { MSP, READ_ONLY_COMMANDS, MspParser, Reader, encodeV2 } from './msp.js';

export const FLASH_BLOCK_SIZE = 4096; // same block size Betaflight Configurator requests
const DEFAULT_TIMEOUT_MS = 1500;
const READ_RETRIES = 5;

export class SerialError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

/**
 * MSP_FC_VERSION: 4.x sends major, minor, patch (3 bytes). 2025.12+ sends years since 2000,
 * month, patch, then a length-prefixed version string (msp.c, API 1.47+).
 */
export function parseFcVersion(bytes) {
  const r = new Reader(bytes);
  const a = r.u8();
  const b = r.u8();
  const c = r.u8();
  if (r.remaining() >= 1) {
    const len = r.u8();
    const s = r.ascii(len).trim();
    if (s) return s;
  }
  return a >= 20 ? `${2000 + a}.${b}.${c}` : `${a}.${b}.${c}`;
}

export function serialSupported() {
  return typeof navigator !== 'undefined' && 'serial' in navigator;
}

/** Turns low-level failures into something a pilot can act on. */
export function friendlyOpenError(err) {
  const msg = String(err?.message ?? err);
  if (/already open|failed to open|access denied|busy|InvalidStateError|NetworkError/i.test(msg) || err?.name === 'NetworkError' || err?.name === 'InvalidStateError') {
    return 'Could not open the port. Another program is probably connected to the flight controller. Click Disconnect in Betaflight Configurator (or close it), then try again.';
  }
  return `Could not open the port: ${msg}`;
}

export class FcConnection {
  /** port: a Web Serial SerialPort (or a test double with the same shape). */
  constructor(port, { timeoutMs = DEFAULT_TIMEOUT_MS, readTimeoutMs = 3000 } = {}) {
    this.port = port;
    this.timeoutMs = timeoutMs;
    this.readTimeoutMs = readTimeoutMs; // flash blocks are bigger, give them longer
    this.pending = null;
    this.queue = Promise.resolve();
    this.badFrames = 0;
    this.closed = false;
    this.textMode = false;
    this.text = '';
    this.lastTextAt = 0;
    this.textWaiter = null;
    this.parser = new MspParser(
      (frame) => this.onFrame(frame),
      () => {
        this.badFrames++;
        // A corrupted reply to the request in flight: fail it now so it gets retried.
        if (this.pending) this.pending.reject(new SerialError('Checksum error on reply', 'crc'));
      },
    );
  }

  async open() {
    try {
      await this.port.open({ baudRate: 115200 });
    } catch (err) {
      throw new SerialError(friendlyOpenError(err), 'open');
    }
    this.writer = this.port.writable.getWriter();
    this.reader = this.port.readable.getReader();
    this.readLoop = this.runReadLoop();
  }

  async runReadLoop() {
    try {
      for (;;) {
        const { value, done } = await this.reader.read();
        if (done) break;
        if (!value) continue;
        if (this.textMode) {
          // CLI mode: plain text (latin1 is fine, the CLI only prints ASCII).
          let s = '';
          for (let i = 0; i < value.length; i++) s += String.fromCharCode(value[i]);
          this.text += s;
          this.lastTextAt = performance.now();
          this.textWaiter?.();
        } else {
          this.parser.push(value);
        }
      }
    } catch {
      /* port errored: unplugged or reset */
    }
    // The stream ended. Remember it so later requests fail straight away instead of timing out.
    this.lost = true;
    if (!this.closed && this.pending) this.pending.reject(new SerialError('The flight controller disconnected.', 'disconnected'));
    this.textWaiter?.();
  }

  /** Raw write, used by the CLI layer (js/serial/cli.js), which owns what may be sent. */
  async writeRaw(bytes) {
    if (this.closed || this.lost) throw new SerialError('The flight controller disconnected.', 'disconnected');
    await this.writer.write(bytes);
  }

  /** Waits until predicate() is true, re-checking whenever text arrives or every 50 ms. */
  waitForText(predicate, timeoutMs) {
    return new Promise((resolve, reject) => {
      const t0 = performance.now();
      let timer = null;
      const check = () => {
        if (predicate()) {
          cleanup();
          resolve();
        } else if (this.lost || this.closed) {
          cleanup();
          reject(new SerialError('The flight controller disconnected.', 'disconnected'));
        } else if (performance.now() - t0 > timeoutMs) {
          cleanup();
          reject(new SerialError('The flight controller stopped answering.', 'timeout'));
        }
      };
      const cleanup = () => {
        clearInterval(timer);
        if (this.textWaiter === check) this.textWaiter = null;
      };
      this.textWaiter = check;
      timer = setInterval(check, 50);
      check();
    });
  }

  onFrame(frame) {
    const p = this.pending;
    if (!p || frame.direction === '<' || frame.cmd !== p.cmd) return; // stray or late reply
    if (frame.error) p.reject(new SerialError(`The flight controller rejected command ${frame.cmd}.`, 'rejected'));
    else p.resolve(frame.payload);
  }

  /** One request at a time, answered in order (MSP is request / response). */
  request(cmd, payload = new Uint8Array(0), { timeoutMs = this.timeoutMs } = {}) {
    if (this.textMode) return Promise.reject(new SerialError('In CLI mode, MSP is not available.', 'climode'));
    if (!READ_ONLY_COMMANDS.has(cmd)) {
      return Promise.reject(new SerialError(`Command ${cmd} is not a read-only command. This app never writes to the flight controller.`, 'forbidden'));
    }
    const run = () =>
      new Promise((resolve, reject) => {
        if (this.closed) {
          reject(new SerialError('Not connected.', 'closed'));
          return;
        }
        if (this.lost) {
          reject(new SerialError('The flight controller disconnected.', 'disconnected'));
          return;
        }
        const timer = setTimeout(() => {
          if (this.pending === entry) this.pending = null;
          reject(new SerialError(`No reply to command ${cmd}.`, 'timeout'));
        }, timeoutMs);
        const entry = {
          cmd,
          resolve: (v) => {
            clearTimeout(timer);
            if (this.pending === entry) this.pending = null;
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            if (this.pending === entry) this.pending = null;
            reject(e);
          },
        };
        this.pending = entry;
        this.writer.write(encodeV2(cmd, payload)).catch((err) => entry.reject(new SerialError(`Write failed: ${err.message}`, 'write')));
      });
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  async identify() {
    const api = new Reader(await this.request(MSP.API_VERSION));
    const info = { mspProtocol: api.u8(), apiMajor: api.u8(), apiMinor: api.u8() };
    info.variant = new Reader(await this.request(MSP.FC_VARIANT)).ascii(4);
    info.version = parseFcVersion(await this.request(MSP.FC_VERSION));
    try {
      info.board = new Reader(await this.request(MSP.BOARD_INFO)).ascii(4);
    } catch {
      info.board = '';
    }
    try {
      const name = await this.request(MSP.NAME);
      info.craftName = String.fromCharCode(...name).replace(/\0+$/, '');
    } catch {
      info.craftName = '';
    }
    return info;
  }

  async flashSummary() {
    const r = new Reader(await this.request(MSP.DATAFLASH_SUMMARY));
    const flags = r.u8();
    const out = { ready: (flags & 1) !== 0, supported: (flags & 2) !== 0, sectors: 0, totalSize: 0, usedSize: 0 };
    if (r.remaining() >= 12) {
      out.sectors = r.u32();
      out.totalSize = r.u32();
      out.usedSize = r.u32();
    }
    return out;
  }

  /** Reads one block. Returns the bytes (possibly fewer than asked, empty at the end of the log). */
  async readBlock(address, size = FLASH_BLOCK_SIZE) {
    const req = new Uint8Array(7);
    req[0] = address & 0xff;
    req[1] = (address >>> 8) & 0xff;
    req[2] = (address >>> 16) & 0xff;
    req[3] = (address >>> 24) & 0xff;
    req[4] = size & 0xff;
    req[5] = (size >> 8) & 0xff;
    req[6] = 0; // no compression: plain bytes, nothing to decode
    const r = new Reader(await this.request(MSP.DATAFLASH_READ, req, { timeoutMs: this.readTimeoutMs }));
    const gotAddress = r.u32();
    if (gotAddress !== address) throw new SerialError(`Asked for address ${address} but got ${gotAddress}.`, 'address');
    const length = r.u16();
    const compression = r.u8();
    if (compression !== 0) throw new SerialError(`Unexpected compressed block (type ${compression}).`, 'compression');
    const data = r.rest();
    if (data.length < length) throw new SerialError(`Block shorter than announced (${data.length} of ${length} bytes).`, 'short');
    return data.subarray(0, length);
  }

  /**
   * Downloads the used part of the flash. onProgress({ bytes, total, bytesPerSec }).
   * signal: AbortSignal to cancel. Returns a Uint8Array.
   */
  async downloadFlash({ onProgress, signal, blockSize = FLASH_BLOCK_SIZE, progressIntervalMs = 100 } = {}) {
    const summary = await this.flashSummary();
    if (!summary.supported) throw new SerialError('This flight controller has no onboard flash for blackbox logs (it may log to an SD card instead).', 'noflash');
    if (!summary.ready) throw new SerialError('The flash chip is busy (it may still be erasing). Wait a few seconds and try again.', 'notready');
    const total = summary.usedSize;
    if (total === 0) throw new SerialError('The flash is empty. Fly a pack with blackbox logging on, then try again.', 'empty');

    const out = new Uint8Array(total);
    let address = 0;
    const t0 = performance.now();
    let lastReport = 0;
    while (address < total) {
      if (signal?.aborted) throw new SerialError('Download cancelled.', 'cancelled');
      let block = null;
      let lastErr = null;
      for (let attempt = 0; attempt <= READ_RETRIES; attempt++) {
        if (signal?.aborted) throw new SerialError('Download cancelled.', 'cancelled');
        try {
          block = await this.readBlock(address, Math.min(blockSize, total - address));
          break;
        } catch (err) {
          lastErr = err;
          if (err.code === 'disconnected' || err.code === 'closed' || err.code === 'forbidden' || err.code === 'compression') throw err;
        }
      }
      if (!block) throw new SerialError(`Reading the flash failed at byte ${address}: ${lastErr?.message ?? 'unknown error'}`, lastErr?.code ?? 'read');
      if (block.length === 0) break; // end of the log volume
      const n = Math.min(block.length, total - address);
      out.set(block.subarray(0, n), address);
      address += n;
      const now = performance.now();
      if (onProgress && (now - lastReport >= progressIntervalMs || address >= total)) {
        lastReport = now;
        onProgress({ bytes: address, total, bytesPerSec: address / Math.max(0.001, (now - t0) / 1000) });
      }
    }
    return address === total ? out : out.slice(0, address);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.pending) this.pending.reject(new SerialError('Disconnected.', 'closed'));
    try {
      await this.reader?.cancel();
    } catch {
      /* already gone */
    }
    try {
      this.reader?.releaseLock();
    } catch {
      /* ignore */
    }
    try {
      this.writer?.releaseLock();
    } catch {
      /* ignore */
    }
    try {
      await this.port.close();
    } catch {
      /* unplugged */
    }
  }
}
