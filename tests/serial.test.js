import { describe, it, expect } from './runner.js';
import { MSP, READ_ONLY_COMMANDS, MspParser, crc8Buf, encodeV1, encodeV2 } from '../js/serial/msp.js';
import { FcConnection, SerialError, parseFcVersion, friendlyOpenError } from '../js/serial/fc.js';
import { FakeFlightController } from './fake-fc.js';
import { writeLog } from './bbl-writer.js';
import { simulateFlight } from './sim.js';
import { buildFlightLog, findLogs } from '../js/blackbox/flightlog.js';

const ascii = (s) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)));

function randomBytes(n, seed = 3) {
  const out = new Uint8Array(n);
  let s = seed;
  for (let i = 0; i < n; i++) {
    s = (s * 1103515245 + 12345) >>> 0;
    out[i] = s >>> 24;
  }
  return out;
}

async function connect(fake, opts = {}) {
  const fc = new FcConnection(fake, { timeoutMs: 300, readTimeoutMs: 300, ...opts });
  await fc.open();
  return fc;
}

async function rejects(promise, code) {
  try {
    await promise;
  } catch (err) {
    if (code) expect.equal(err.code, code, `error code (${err.message})`);
    return err;
  }
  throw new Error('expected a rejection');
}

describe('MSP framing', () => {
  it('CRC-8/DVB-S2 matches the standard check value', () => {
    expect.equal(crc8Buf(ascii('123456789')), 0xbc);
  });

  it('encodes a v2 request like the firmware expects', () => {
    const f = encodeV2(MSP.DATAFLASH_READ, Uint8Array.from([1, 2, 3]));
    expect.arrayEqual(Array.from(f.slice(0, 8)), [0x24, 0x58, 0x3c, 0, 71, 0, 3, 0]);
    expect.equal(f[11], crc8Buf(f, 3, 11));
  });

  it('parses a hand-built v1 reply', () => {
    const frames = [];
    const p = new MspParser((fr) => frames.push(fr));
    // $M> size 3, cmd 1, payload 0 1 46, checksum 3^1^0^1^46 = 45
    p.push(Uint8Array.from([0x24, 0x4d, 0x3e, 3, 1, 0, 1, 46, 45]));
    expect.equal(frames.length, 1);
    expect.equal(frames[0].cmd, 1);
    expect.arrayEqual(Array.from(frames[0].payload), [0, 1, 46]);
  });

  it('reassembles frames split byte by byte, skips garbage and reports bad checksums', () => {
    const frames = [];
    const bad = [];
    const p = new MspParser((fr) => frames.push(fr), (b) => bad.push(b));
    const good = encodeV2(MSP.DATAFLASH_READ, randomBytes(4103), '>');
    const corrupt = encodeV2(MSP.NAME, ascii('QUAD'), '>');
    corrupt[corrupt.length - 1] ^= 0x55;
    const stream = [...ascii('noise$$M'), ...good, 0x00, 0x24, ...corrupt, ...encodeV1(MSP.FC_VARIANT, ascii('BTFL'))];
    for (const b of stream) p.push([b]);
    expect.equal(frames.length, 2, 'two good frames');
    expect.equal(frames[0].payload.length, 4103);
    expect.equal(frames[1].cmd, MSP.FC_VARIANT);
    expect.equal(bad.length, 1, 'one bad checksum');
  });

  it('handles v1 jumbo frames', () => {
    const frames = [];
    const p = new MspParser((fr) => frames.push(fr));
    const payload = randomBytes(1000, 9);
    p.push(encodeV1(MSP.DATAFLASH_READ, payload));
    expect.equal(frames.length, 1);
    expect.arrayEqual(Array.from(frames[0].payload), Array.from(payload));
  });

  it('marks error replies', () => {
    const frames = [];
    new MspParser((fr) => frames.push(fr)).push(encodeV2(250, new Uint8Array(0), '!'));
    expect.ok(frames[0].error);
  });

  it('only read commands are allowed, erase is not', () => {
    expect.ok(!READ_ONLY_COMMANDS.has(MSP.DATAFLASH_ERASE));
    for (const c of READ_ONLY_COMMANDS) expect.ok([1, 2, 3, 4, 10, 70, 71].includes(c), `command ${c}`);
  });
});

describe('Flight controller connection (simulated)', () => {
  it('identifies a 4.5 board', async () => {
    const fake = new FakeFlightController({ craftName: 'MOB6' });
    const fc = await connect(fake);
    const info = await fc.identify();
    await fc.close();
    expect.equal(info.variant, 'BTFL');
    expect.equal(info.version, '4.5.1');
    expect.equal(info.craftName, 'MOB6');
    expect.equal(info.board, 'S7X2');
  });

  it('reads 2025.12 style versions (years since 2000 plus a version string)', () => {
    expect.equal(parseFcVersion(Uint8Array.from([25, 12, 1, 9, ...ascii('2025.12.1')])), '2025.12.1');
    expect.equal(parseFcVersion(Uint8Array.from([26, 6, 0])), '2026.6.0');
    expect.equal(parseFcVersion(Uint8Array.from([4, 3, 0])), '4.3.0');
  });

  it('downloads the flash byte for byte, with USB packets split anywhere', async () => {
    const flash = randomBytes(150000, 5);
    const fake = new FakeFlightController({ flash });
    const fc = await connect(fake);
    const progress = [];
    const got = await fc.downloadFlash({ onProgress: (p) => progress.push(p) });
    await fc.close();
    expect.equal(got.length, flash.length);
    expect.arrayEqual(got, flash, 'flash contents');
    expect.equal(progress[progress.length - 1].bytes, flash.length, 'progress reaches 100%');
  });

  it('copes with firmware that sends smaller blocks than asked', async () => {
    const flash = randomBytes(20000, 6);
    const fc = await connect(new FakeFlightController({ flash, maxChunk: 1000 }));
    const got = await fc.downloadFlash();
    await fc.close();
    expect.arrayEqual(got, flash);
  });

  it('retries corrupted, dropped and misaddressed blocks', async () => {
    const flash = randomBytes(120000, 7);
    const fake = new FakeFlightController({ flash, faults: { crcEvery: 5, dropEvery: 7, wrongAddressEvery: 11 } });
    const fc = await connect(fake);
    const got = await fc.downloadFlash();
    await fc.close();
    expect.arrayEqual(got, flash, 'still exact');
    expect.ok(fake.readRequests > Math.ceil(flash.length / 4096), 'some blocks were re-read');
  });

  it('understands v1 replies too', async () => {
    const flash = randomBytes(9000, 8);
    const fc = await connect(new FakeFlightController({ flash, replyInV1: true }));
    expect.arrayEqual(await fc.downloadFlash(), flash);
    await fc.close();
  });

  it('never sends anything but read commands', async () => {
    const fake = new FakeFlightController({ flash: randomBytes(10000) });
    const fc = await connect(fake);
    await fc.identify();
    await fc.downloadFlash();
    const err = await rejects(fc.request(MSP.DATAFLASH_ERASE), 'forbidden');
    expect.ok(/never writes/.test(err.message));
    await rejects(fc.request(203), 'forbidden'); // MSP_SET_RAW_RC
    await fc.close();
    expect.ok(!fake.erased, 'flash not erased');
    expect.ok(fake.received.every((c) => READ_ONLY_COMMANDS.has(c)), `received ${[...new Set(fake.received)]}`);
  });

  it('explains an empty flash, no flash chip and a busy chip', async () => {
    for (const [opts, code] of [[{ flash: new Uint8Array(0) }, 'empty'], [{ flashSupported: false }, 'noflash'], [{ flash: randomBytes(10), flashReady: false }, 'notready']]) {
      const fc = await connect(new FakeFlightController(opts));
      await rejects(fc.downloadFlash(), code);
      await fc.close();
    }
  });

  it('can be cancelled', async () => {
    const fc = await connect(new FakeFlightController({ flash: randomBytes(400000) }));
    const ac = new AbortController();
    const p = fc.downloadFlash({ signal: ac.signal, progressIntervalMs: 0, onProgress: (pr) => pr.bytes > 50000 && ac.abort() });
    await rejects(p, 'cancelled');
    await fc.close();
  });

  it('reports an unplugged quad instead of hanging', async () => {
    const fake = new FakeFlightController({ flash: randomBytes(400000) });
    const fc = await connect(fake);
    const p = fc.downloadFlash({ progressIntervalMs: 0, onProgress: (pr) => pr.bytes > 40000 && pr.bytes < 50000 && fake.unplug() });
    const t0 = performance.now();
    const err = await rejects(p);
    expect.ok(performance.now() - t0 < 1000, 'fails fast, no timeout and retry loop');
    expect.ok(/disconnect/i.test(err.message), err.message);
    await fc.close();
  });

  it('gives a useful message when Betaflight Configurator has the port', async () => {
    const fake = new FakeFlightController({ openError: new DOMException('Failed to open serial port.', 'NetworkError') });
    const err = await rejects(new FcConnection(fake).open(), 'open');
    expect.ok(/Betaflight Configurator/.test(err.message));
    expect.ok(/Betaflight Configurator/.test(friendlyOpenError(new DOMException('x', 'InvalidStateError'))));
    expect.ok(err instanceof SerialError);
  });

  it('a downloaded flash decodes as a blackbox log', async () => {
    const sim = simulateFlight({ seed: 2, seconds: 6 });
    const log = writeLog(sim.frames, { headers: sim.headers, iInterval: 64 });
    const fc = await connect(new FakeFlightController({ flash: log, faults: { crcEvery: 9 } }));
    const bytes = await fc.downloadFlash();
    await fc.close();
    const fl = buildFlightLog(bytes, findLogs(bytes)[0]);
    expect.equal(fl.n, sim.frames.length);
  });
});
