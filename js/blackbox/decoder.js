// Betaflight blackbox (.BBL / .BFL) decoder.
//
// Written from the format as defined in Betaflight firmware:
//   src/main/blackbox/blackbox.c           (field table, predictors, frame scheduling)
//   src/main/blackbox/blackbox_encoding.c  (byte level encodings)
// Frame validation rules follow the behaviour of Betaflight's blackbox-log-viewer so a
// log that opens there decodes the same way here.

export const LOG_START_MARKER = 'H Product:Blackbox flight data recorder by Nicholas Sherlock';

export const ENC = {
  SIGNED_VB: 0,
  UNSIGNED_VB: 1,
  NEG_14BIT: 3,
  TAG8_8SVB: 6,
  TAG2_3S32: 7,
  TAG8_4S16: 8,
  NULL: 9,
  TAG2_3SVARIABLE: 10,
};

export const PRED = {
  ZERO: 0,
  PREVIOUS: 1,
  STRAIGHT_LINE: 2,
  AVERAGE_2: 3,
  MINTHROTTLE: 4,
  MOTOR_0: 5,
  INC: 6,
  HOME_COORD: 7,
  P1500: 8,
  VBATREF: 9,
  LAST_MAIN_FRAME_TIME: 10,
  MINMOTOR: 11,
  HOME_COORD_1: 256, // internal: second half of a home coordinate pair
};

export const EVENT = {
  SYNC_BEEP: 0,
  INFLIGHT_ADJUSTMENT: 13,
  LOGGING_RESUME: 14,
  DISARM: 15,
  FLIGHT_MODE: 30,
  LOG_END: 255,
};

const MAX_FRAME_LENGTH = 256;
const MAX_TIME_JUMP_US = 10 * 1000000;
const MAX_ITERATION_JUMP = 500 * 10;

const CH_H = 72; // 'H'
const CH_SPACE = 32;
const CH_NEWLINE = 10;
const FRAME_MARKERS = new Set([73, 80, 69, 83, 71, 72]); // I P E S G H

// Fields copied out of every main frame. Everything else is decoded (it has to be, for
// prediction) but not stored, which keeps memory sane for long 4k logs.
const WANTED_FIELD = /^(time|loopIteration|axis[PIDF]\[[0-2]\]|rcCommand\[[0-3]\]|setpoint\[[0-3]\]|gyroADC\[[0-2]\]|gyroUnfilt\[[0-2]\]|motor\[[0-7]\]|eRPM\[[0-7]\]|debug\[[0-7]\]|vbatLatest)$/;

// ---------------------------------------------------------------------------
// Byte stream

class ByteStream {
  constructor(bytes, start, end) {
    this.data = bytes;
    this.pos = start;
    this.end = end;
    this.eof = false;
  }

  readByte() {
    if (this.pos >= this.end) {
      this.eof = true;
      return 0;
    }
    return this.data[this.pos++];
  }

  readUnsignedVB() {
    let result = 0;
    for (let i = 0, shift = 0; i < 5; i++, shift += 7) {
      const b = this.readByte();
      if (this.eof) return 0;
      result = (result | ((b & 0x7f) << shift)) >>> 0;
      if (b < 128) return result;
    }
    // More than 5 bytes means we are reading garbage.
    return 0;
  }

  readSignedVB() {
    const u = this.readUnsignedVB();
    return (u >>> 1) ^ -(u & 1); // zigzag decode
  }

  readU32() {
    const b0 = this.readByte(), b1 = this.readByte(), b2 = this.readByte(), b3 = this.readByte();
    return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
  }

  readTag2_3S32(out) {
    let lead = this.readByte();
    switch (lead >> 6) {
      case 0:
        out[0] = signExtend((lead >> 4) & 0x03, 2);
        out[1] = signExtend((lead >> 2) & 0x03, 2);
        out[2] = signExtend(lead & 0x03, 2);
        break;
      case 1: {
        out[0] = signExtend(lead & 0x0f, 4);
        const b = this.readByte();
        out[1] = signExtend(b >> 4, 4);
        out[2] = signExtend(b & 0x0f, 4);
        break;
      }
      case 2:
        out[0] = signExtend(lead & 0x3f, 6);
        out[1] = signExtend(this.readByte() & 0x3f, 6);
        out[2] = signExtend(this.readByte() & 0x3f, 6);
        break;
      default:
        this.readSizedTriple(lead, out);
    }
  }

  // Matches blackboxWriteTag2_3SVariable in firmware (bit layouts 2/2/2, 5/5/4, 8/7/7, sized).
  readTag2_3SVariable(out) {
    const lead = this.readByte();
    switch (lead >> 6) {
      case 0:
        out[0] = signExtend((lead >> 4) & 0x03, 2);
        out[1] = signExtend((lead >> 2) & 0x03, 2);
        out[2] = signExtend(lead & 0x03, 2);
        break;
      case 1: {
        const b2 = this.readByte();
        out[0] = signExtend((lead >> 1) & 0x1f, 5);
        out[1] = signExtend(((lead & 0x01) << 4) | (b2 >> 4), 5);
        out[2] = signExtend(b2 & 0x0f, 4);
        break;
      }
      case 2: {
        const b2 = this.readByte();
        const b3 = this.readByte();
        out[0] = signExtend(((lead & 0x3f) << 2) | (b2 >> 6), 8);
        out[1] = signExtend(((b2 & 0x3f) << 1) | (b3 >> 7), 7);
        out[2] = signExtend(b3 & 0x7f, 7);
        break;
      }
      default:
        this.readSizedTriple(lead, out);
    }
  }

  readSizedTriple(lead, out) {
    for (let i = 0; i < 3; i++, lead >>= 2) {
      switch (lead & 0x03) {
        case 0:
          out[i] = signExtend(this.readByte(), 8);
          break;
        case 1: {
          const b1 = this.readByte(), b2 = this.readByte();
          out[i] = signExtend(b1 | (b2 << 8), 16);
          break;
        }
        case 2: {
          const b1 = this.readByte(), b2 = this.readByte(), b3 = this.readByte();
          out[i] = signExtend(b1 | (b2 << 8) | (b3 << 16), 24);
          break;
        }
        default: {
          const b1 = this.readByte(), b2 = this.readByte(), b3 = this.readByte(), b4 = this.readByte();
          out[i] = b1 | (b2 << 8) | (b3 << 16) | (b4 << 24);
        }
      }
    }
  }

  // Data version 2 layout (nibble packed, high nibble first). Version 1 kept for very old logs.
  readTag8_4S16(out, dataVersion) {
    let selector = this.readByte();
    if (dataVersion < 2) {
      for (let i = 0; i < 4; i++, selector >>= 2) {
        switch (selector & 0x03) {
          case 0: out[i] = 0; break;
          case 1: {
            const c = this.readByte();
            out[i] = signExtend(c & 0x0f, 4);
            i++;
            selector >>= 2;
            out[i] = signExtend(c >> 4, 4);
            break;
          }
          case 2: out[i] = signExtend(this.readByte(), 8); break;
          default: {
            const c1 = this.readByte(), c2 = this.readByte();
            out[i] = signExtend(c1 | (c2 << 8), 16);
          }
        }
      }
      return;
    }
    let nibbleIndex = 0;
    let buffer = 0;
    for (let i = 0; i < 4; i++, selector >>= 2) {
      switch (selector & 0x03) {
        case 0:
          out[i] = 0;
          break;
        case 1:
          if (nibbleIndex === 0) {
            buffer = this.readByte();
            out[i] = signExtend(buffer >> 4, 4);
            nibbleIndex = 1;
          } else {
            out[i] = signExtend(buffer & 0x0f, 4);
            nibbleIndex = 0;
          }
          break;
        case 2:
          if (nibbleIndex === 0) {
            out[i] = signExtend(this.readByte(), 8);
          } else {
            let c = (buffer & 0x0f) << 4;
            buffer = this.readByte();
            c |= buffer >> 4;
            out[i] = signExtend(c, 8);
          }
          break;
        default:
          if (nibbleIndex === 0) {
            const c1 = this.readByte(), c2 = this.readByte();
            out[i] = signExtend((c1 << 8) | c2, 16);
          } else {
            const c1 = this.readByte(), c2 = this.readByte();
            out[i] = signExtend(((buffer & 0x0f) << 12) | (c1 << 4) | (c2 >> 4), 16);
            buffer = c2;
          }
      }
    }
  }

  readTag8_8SVB(out, count) {
    if (count === 1) {
      out[0] = this.readSignedVB();
      return;
    }
    const header = this.readByte();
    for (let i = 0; i < count; i++) {
      out[i] = (header >> i) & 0x01 ? this.readSignedVB() : 0;
    }
  }
}

function signExtend(value, bits) {
  const shift = 32 - bits;
  return (value << shift) >> shift;
}

// ---------------------------------------------------------------------------
// Log discovery and header parsing

/** Finds every log in a file (a flash dump can hold several). Returns [{start, end}]. */
export function findLogs(bytes) {
  const marker = new TextEncoder().encode(LOG_START_MARKER);
  const starts = [];
  const first = marker[0];
  outer: for (let i = 0; i <= bytes.length - marker.length; i++) {
    if (bytes[i] !== first) continue;
    for (let j = 1; j < marker.length; j++) {
      if (bytes[i + j] !== marker[j]) continue outer;
    }
    starts.push(i);
    i += marker.length - 1;
  }
  return starts.map((start, idx) => ({
    start,
    end: idx + 1 < starts.length ? starts[idx + 1] : bytes.length,
  }));
}

function emptyFrameDef() {
  return { name: [], signed: [], predictor: [], encoding: [], count: 0, index: {} };
}

/**
 * Parses header lines. Returns {headers, frameDefs, dataStart}.
 * Header values stay as raw strings. Interpretation happens in log.js.
 */
export function parseHeader(bytes, start, end) {
  const headers = {};
  const frameDefs = {};
  const decoder = new TextDecoder('latin1');
  let pos = start;

  while (pos < end) {
    const c = bytes[pos];
    if (c === CH_H && bytes[pos + 1] === CH_SPACE) {
      let lineEnd = pos + 2;
      while (lineEnd < end && bytes[lineEnd] !== CH_NEWLINE && bytes[lineEnd] !== 0 && lineEnd - pos < 1024) lineEnd++;
      if (bytes[lineEnd] !== CH_NEWLINE) {
        pos++;
        continue;
      }
      const line = decoder.decode(bytes.subarray(pos + 2, lineEnd));
      const colon = line.indexOf(':');
      if (colon > 0) {
        const key = line.slice(0, colon);
        const value = line.slice(colon + 1);
        const fieldMatch = /^Field (.) (name|signed|predictor|encoding)$/.exec(key);
        if (fieldMatch) {
          const def = (frameDefs[fieldMatch[1]] ??= emptyFrameDef());
          if (fieldMatch[2] === 'name') {
            def.name = value.split(',').map((n) => n.replace(/^gyroData/, 'gyroADC'));
            def.count = def.name.length;
            def.name.forEach((n, i) => (def.index[n] = i));
          } else {
            def[fieldMatch[2]] = value.split(',').map((v) => parseInt(v, 10));
          }
        } else {
          headers[key] = value;
        }
      }
      pos = lineEnd + 1;
    } else if (FRAME_MARKERS.has(c) && c !== CH_H) {
      break;
    } else {
      pos++; // skip garbage between header and data
    }
  }

  const I = frameDefs.I;
  if (!I || I.count === 0 || I.encoding.length !== I.count || I.predictor.length !== I.count) {
    throw new Error('This log is missing its I-frame field definitions. The header may be corrupt or this is not a Betaflight blackbox log.');
  }
  const P = frameDefs.P;
  if (!P || P.encoding.length !== I.count || P.predictor.length !== I.count) {
    throw new Error('This log is missing its P-frame field definitions. The header may be corrupt.');
  }
  P.name = I.name;
  P.count = I.count;
  P.index = I.index;
  P.signed = I.signed;

  // Home coordinate predictors come in lat/lon pairs. Tag the second one.
  const G = frameDefs.G;
  if (G) {
    for (let i = 1; i < G.count; i++) {
      if (G.predictor[i - 1] === PRED.HOME_COORD && G.predictor[i] === PRED.HOME_COORD) {
        G.predictor[i] = PRED.HOME_COORD_1;
      }
    }
  }

  return { headers, frameDefs, dataStart: pos };
}

// ---------------------------------------------------------------------------
// Growable column storage

class Column {
  constructor(initial = 65536) {
    this.data = new Int32Array(initial);
    this.length = 0;
  }
  push(v) {
    if (this.length === this.data.length) {
      const bigger = new Int32Array(this.data.length * 2);
      bigger.set(this.data);
      this.data = bigger;
    }
    this.data[this.length++] = v;
  }
  finish() {
    return this.data.slice(0, this.length);
  }
}

// ---------------------------------------------------------------------------
// Data section

/**
 * Decodes one log. Returns:
 * {
 *   headers, frameDefs,
 *   fields: { name: Int32Array },   // main frame values, only the WANTED ones
 *   frameCount, events: [{type, time, data}],
 *   stats: { corruptFrames, validI, validP, desyncs, bytes }
 * }
 */
export function decodeLog(bytes, start, end, onProgress) {
  const { headers, frameDefs, dataStart } = parseHeader(bytes, start, end);
  const I = frameDefs.I;
  const P = frameDefs.P;
  const fieldCount = I.count;

  const dataVersion = parseInt(headers['Data version'] ?? '2', 10);

  // Frame scheduling (see blackboxShouldLogPFrame / shouldHaveFrame in the viewer).
  const iInterval = Math.max(1, parseInt(headers['I interval'] ?? '32', 10) || 32);
  let pNum = 1;
  let pDenom = 1;
  const pIntervalRaw = headers['P interval'];
  if (pIntervalRaw !== undefined) {
    const slash = pIntervalRaw.indexOf('/');
    if (slash >= 0) {
      pNum = parseInt(pIntervalRaw.slice(0, slash), 10) || 1;
      pDenom = parseInt(pIntervalRaw.slice(slash + 1), 10) || 1;
    } else {
      pDenom = parseInt(pIntervalRaw, 10) || 1;
    }
  }
  const shouldHaveFrame = (index) => (((index % iInterval) + pNum - 1) % pDenom) < pNum;

  // Values the predictors need.
  let minthrottle = parseInt(headers.minthrottle ?? '1150', 10);
  let motorOutputLow = minthrottle;
  if (headers.motorOutput) {
    motorOutputLow = parseInt(headers.motorOutput.split(',')[0], 10);
  }
  const vbatref = parseInt(headers.vbatref ?? '4095', 10);

  const iterIdx = I.index.loopIteration ?? 0;
  const timeIdx = I.index.time ?? 1;
  const motor0Idx = I.index['motor[0]'];

  // Storage
  const wanted = [];
  I.name.forEach((n, i) => {
    if (WANTED_FIELD.test(n)) wanted.push({ name: n, idx: i, col: new Column() });
  });

  // History ring for main frames
  const ring = [new Int32Array(fieldCount), new Int32Array(fieldCount), new Int32Array(fieldCount)];
  let cur = 0;
  let prev = -1;
  let prev2 = -1;
  let mainStreamValid = false;
  let lastIter = -1;
  let lastTime = -1;
  let rejectedI = null;

  const gpsHomeFrame = frameDefs.H ? new Int32Array(frameDefs.H.count) : null;
  const gpsHome = frameDefs.H ? new Int32Array(frameDefs.H.count) : null;
  const scratch = new Int32Array(Math.max(fieldCount, frameDefs.S?.count ?? 0, frameDefs.G?.count ?? 0, frameDefs.H?.count ?? 0, 8));

  const events = [];
  const stats = { corruptFrames: 0, validI: 0, validP: 0, desyncs: 0, bytes: end - dataStart };
  let frameCount = 0;

  const stream = new ByteStream(bytes, dataStart, end);
  const values = new Int32Array(8);

  function predict(fieldIndex, predictor, value, current, previous, previous2) {
    switch (predictor) {
      case PRED.ZERO:
        return value;
      case PRED.PREVIOUS:
        return previous ? value + previous[fieldIndex] : value;
      case PRED.STRAIGHT_LINE:
        return previous ? value + 2 * previous[fieldIndex] - previous2[fieldIndex] : value;
      case PRED.AVERAGE_2:
        // Integer division truncating toward zero, as the firmware does in C.
        return previous ? value + Math.trunc((previous[fieldIndex] + previous2[fieldIndex]) / 2) : value;
      case PRED.MINTHROTTLE:
        return (value | 0) + minthrottle;
      case PRED.MINMOTOR:
        return (value | 0) + motorOutputLow;
      case PRED.MOTOR_0:
        return value + current[motor0Idx];
      case PRED.P1500:
        return value + 1500;
      case PRED.VBATREF:
        return value + vbatref;
      case PRED.LAST_MAIN_FRAME_TIME:
        return prev >= 0 ? value + ring[prev][timeIdx] : value;
      case PRED.HOME_COORD:
        return gpsHome ? value + gpsHome[0] : value;
      case PRED.HOME_COORD_1:
        return gpsHome ? value + gpsHome[1] : value;
      default:
        throw new Error(`Unsupported field predictor ${predictor}`);
    }
  }

  function parseFields(def, current, previous, previous2, skipped) {
    const { predictor, encoding, count } = def;
    let i = 0;
    while (i < count) {
      if (predictor[i] === PRED.INC) {
        current[i] = skipped + 1 + (previous ? previous[i] : 0);
        i++;
        continue;
      }
      const enc = encoding[i];
      switch (enc) {
        case ENC.SIGNED_VB:
          current[i] = predict(i, predictor[i], stream.readSignedVB(), current, previous, previous2);
          i++;
          break;
        case ENC.UNSIGNED_VB:
          current[i] = predict(i, predictor[i], stream.readUnsignedVB(), current, previous, previous2);
          i++;
          break;
        case ENC.NEG_14BIT:
          current[i] = predict(i, predictor[i], -signExtend(stream.readUnsignedVB(), 14), current, previous, previous2);
          i++;
          break;
        case ENC.NULL:
          current[i] = predict(i, predictor[i], 0, current, previous, previous2);
          i++;
          break;
        case ENC.TAG8_4S16:
          stream.readTag8_4S16(values, dataVersion);
          for (let j = 0; j < 4 && i < count; j++, i++) current[i] = predict(i, predictor[i], values[j], current, previous, previous2);
          break;
        case ENC.TAG2_3S32:
          stream.readTag2_3S32(values);
          for (let j = 0; j < 3 && i < count; j++, i++) current[i] = predict(i, predictor[i], values[j], current, previous, previous2);
          break;
        case ENC.TAG2_3SVARIABLE:
          stream.readTag2_3SVariable(values);
          for (let j = 0; j < 3 && i < count; j++, i++) current[i] = predict(i, predictor[i], values[j], current, previous, previous2);
          break;
        case ENC.TAG8_8SVB: {
          let j = i + 1;
          while (j < i + 8 && j < count && encoding[j] === ENC.TAG8_8SVB) j++;
          const groupCount = j - i;
          stream.readTag8_8SVB(values, groupCount);
          for (let k = 0; k < groupCount; k++, i++) current[i] = predict(i, predictor[i], values[k], current, previous, previous2);
          break;
        }
        default:
          throw new Error(`Unsupported field encoding ${enc} for field "${def.name[i] ?? i}"`);
      }
    }
  }

  function countSkippedFrames() {
    if (lastIter < 0) return 0;
    let count = 0;
    // Bounded so a corrupt header (pDenom huge) cannot hang the loop.
    for (let f = lastIter + 1; !shouldHaveFrame(f) && count < 65536; f++) count++;
    return count;
  }

  function storeFrame(frame) {
    for (let k = 0; k < wanted.length; k++) wanted[k].col.push(frame[wanted[k].idx]);
    frameCount++;
  }

  function invalidate() {
    mainStreamValid = false;
    prev = -1;
    prev2 = -1;
  }

  let pendingEvent = null;

  function parseEvent() {
    const type = stream.readByte();
    const ev = { type, data: {} };
    switch (type) {
      case EVENT.SYNC_BEEP:
        ev.data.time = stream.readUnsignedVB();
        break;
      case EVENT.FLIGHT_MODE:
        ev.data.flags = stream.readUnsignedVB();
        ev.data.lastFlags = stream.readUnsignedVB();
        break;
      case EVENT.DISARM:
        ev.data.reason = stream.readUnsignedVB();
        break;
      case EVENT.INFLIGHT_ADJUSTMENT: {
        const fn = stream.readByte();
        ev.data.func = fn & 127;
        ev.data.value = fn < 128 ? stream.readSignedVB() : stream.readU32();
        break;
      }
      case EVENT.LOGGING_RESUME:
        ev.data.logIteration = stream.readUnsignedVB();
        ev.data.currentTime = stream.readUnsignedVB();
        break;
      case EVENT.LOG_END: {
        const msg = 'End of log\0';
        let ok = true;
        for (let k = 0; k < msg.length; k++) {
          if (stream.readByte() !== msg.charCodeAt(k)) ok = false;
        }
        ev.data.ok = ok;
        if (!ok) return null;
        break;
      }
      default:
        // 10-12 are unused autotune events in modern firmware. Anything else is noise.
        return null;
    }
    return ev;
  }

  const progressStep = Math.max(1, Math.floor((end - dataStart) / 50));
  let nextProgress = dataStart + progressStep;

  while (stream.pos < stream.end) {
    if (onProgress && stream.pos >= nextProgress) {
      onProgress((stream.pos - dataStart) / (end - dataStart));
      nextProgress = stream.pos + progressStep;
    }

    const frameStart = stream.pos;
    const marker = stream.readByte();
    const type = String.fromCharCode(marker);
    stream.eof = false;

    if (!(type === 'E' || ((type === 'I' || type === 'P' || type === 'S' || type === 'G' || type === 'H') && frameDefs[type]))) {
      // Not a frame we know about. Lose sync and keep scanning.
      if (mainStreamValid) invalidate();
      continue;
    }

    let parsedOk = true;
    let ev = null;
    let skipped = 0;
    const target = type === 'I' || type === 'P' ? ring[cur] : scratch;
    try {
      switch (type) {
        case 'I':
          parseFields(I, target, prev >= 0 ? ring[prev] : null, null, 0);
          break;
        case 'P':
          if (!mainStreamValid || prev < 0) {
            // Still need to consume the bytes to find the next frame, so decode into scratch.
            parseFields(P, scratch, prev >= 0 ? ring[prev] : ring[cur], prev2 >= 0 ? ring[prev2] : ring[cur], 0);
          } else {
            skipped = countSkippedFrames();
            parseFields(P, target, ring[prev], ring[prev2], skipped);
          }
          break;
        case 'S':
          parseFields(frameDefs.S, scratch, null, null, 0);
          break;
        case 'G':
          parseFields(frameDefs.G, scratch, null, null, 0);
          break;
        case 'H':
          parseFields(frameDefs.H, gpsHomeFrame, null, null, 0);
          break;
        case 'E':
          ev = parseEvent();
          if (!ev) parsedOk = false;
          break;
      }
    } catch (err) {
      parsedOk = false;
    }

    const frameLen = stream.pos - frameStart;
    const atEnd = stream.pos >= stream.end;
    const nextLooksValid = atEnd || FRAME_MARKERS.has(stream.data[stream.pos]);
    const logEnded = ev && ev.type === EVENT.LOG_END;

    if (!parsedOk || stream.eof || frameLen > MAX_FRAME_LENGTH || (!nextLooksValid && !logEnded)) {
      // Corrupt frame: resync from the byte after this frame's marker.
      stats.corruptFrames++;
      invalidate();
      stream.pos = frameStart + 1;
      stream.eof = false;
      continue;
    }

    switch (type) {
      case 'I': {
        const iter = target[iterIdx];
        const time = target[timeIdx];
        let accept = true;
        if (lastIter >= 0) {
          // Differences are taken as signed 32-bit so the uint32 time counter can wrap safely.
          const dIter = (iter - lastIter) | 0;
          const dTime = (time - lastTime) | 0;
          accept = dIter >= 0 && dIter < MAX_ITERATION_JUMP && dTime >= 0 && dTime < MAX_TIME_JUMP_US;
          if (!accept && rejectedI) {
            // Two rejected I-frames that agree with each other mean the log really did jump
            // (long corrupt stretch with no resume event). Resync instead of dropping the rest.
            const rIter = (iter - rejectedI.iter) | 0;
            const rTime = (time - rejectedI.time) | 0;
            if (rIter > 0 && rIter < MAX_ITERATION_JUMP && rTime > 0 && rTime < MAX_TIME_JUMP_US) accept = true;
          }
        }
        if (accept) {
          rejectedI = null;
          lastIter = iter;
          lastTime = time;
          mainStreamValid = true;
          stats.validI++;
          storeFrame(target);
          // Both history slots become this I-frame.
          prev = cur;
          prev2 = cur;
          cur = (cur + 1) % 3;
        } else {
          rejectedI = { iter, time };
          stats.desyncs++;
          invalidate();
        }
        break;
      }
      case 'P': {
        if (!mainStreamValid || prev < 0) break;
        const iter = target[iterIdx];
        const time = target[timeIdx];
        if (((time - lastTime) | 0) > MAX_TIME_JUMP_US || ((iter - lastIter) | 0) > MAX_ITERATION_JUMP) {
          stats.desyncs++;
          invalidate();
          break;
        }
        lastIter = iter;
        lastTime = time;
        stats.validP++;
        storeFrame(target);
        // cur always sits one slot after prev, so the three slots never alias.
        prev2 = prev;
        prev = cur;
        cur = (cur + 1) % 3;
        break;
      }
      case 'H':
        gpsHome.set(gpsHomeFrame);
        break;
      case 'E':
        if (ev.type === EVENT.LOGGING_RESUME) {
          lastIter = ev.data.logIteration;
          lastTime = ev.data.currentTime;
        }
        events.push({ type: ev.type, time: lastTime, data: ev.data });
        break;
      default:
        break;
    }

    if (logEnded) break;
  }

  if (onProgress) onProgress(1);

  const fields = {};
  for (const w of wanted) fields[w.name] = w.col.finish();

  return { headers, frameDefs, fields, frameCount, events, stats };
}
