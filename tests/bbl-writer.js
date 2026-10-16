// Test helper: writes Betaflight blackbox logs.
// The byte encoders are ported line by line from Betaflight's blackbox_encoding.c so the
// decoder is tested against the firmware's bit layouts, not against itself.

import { ENC, PRED } from '../js/blackbox/decoder.js';

export class ByteWriter {
  constructor() {
    this.buf = new Uint8Array(1 << 16);
    this.len = 0;
  }
  write(b) {
    if (this.len === this.buf.length) {
      const n = new Uint8Array(this.buf.length * 2);
      n.set(this.buf);
      this.buf = n;
    }
    this.buf[this.len++] = b & 0xff;
  }
  writeString(s) {
    for (let i = 0; i < s.length; i++) this.write(s.charCodeAt(i));
  }
  bytes() {
    return this.buf.slice(0, this.len);
  }

  // blackboxWriteUnsignedVB
  unsignedVB(value) {
    value >>>= 0;
    while (value > 127) {
      this.write((value | 0x80) & 0xff);
      value >>>= 7;
    }
    this.write(value);
  }
  // blackboxWriteSignedVB (zigzag)
  signedVB(value) {
    this.unsignedVB(((value << 1) ^ (value >> 31)) >>> 0);
  }

  // blackboxWriteTag2_3S32
  tag2_3S32(values) {
    const BITS_2 = 0, BITS_4 = 1, BITS_6 = 2, BITS_32 = 3;
    let selector = BITS_2;
    for (let x = 0; x < 3; x++) {
      if (values[x] >= 32 || values[x] < -32) {
        selector = BITS_32;
        break;
      }
      if (values[x] >= 8 || values[x] < -8) {
        if (selector < BITS_6) selector = BITS_6;
      } else if (values[x] >= 2 || values[x] < -2) {
        if (selector < BITS_4) selector = BITS_4;
      }
    }
    switch (selector) {
      case BITS_2:
        this.write((selector << 6) | ((values[0] & 0x03) << 4) | ((values[1] & 0x03) << 2) | (values[2] & 0x03));
        break;
      case BITS_4:
        this.write((selector << 6) | (values[0] & 0x0f));
        this.write((values[1] << 4) | (values[2] & 0x0f));
        break;
      case BITS_6:
        this.write((selector << 6) | (values[0] & 0x3f));
        this.write(values[1] & 0xff);
        this.write(values[2] & 0xff);
        break;
      default:
        this.sized(selector, values);
    }
  }

  sized(selector, values) {
    let selector2 = 0;
    for (let x = 2; x >= 0; x--) {
      selector2 <<= 2;
      if (values[x] < 128 && values[x] >= -128) selector2 |= 0;
      else if (values[x] < 32768 && values[x] >= -32768) selector2 |= 1;
      else if (values[x] < 8388608 && values[x] >= -8388608) selector2 |= 2;
      else selector2 |= 3;
    }
    this.write((selector << 6) | selector2);
    for (let x = 0; x < 3; x++, selector2 >>= 2) {
      switch (selector2 & 0x03) {
        case 0: this.write(values[x]); break;
        case 1: this.write(values[x]); this.write(values[x] >> 8); break;
        case 2: this.write(values[x]); this.write(values[x] >> 8); this.write(values[x] >> 16); break;
        default: this.write(values[x]); this.write(values[x] >> 8); this.write(values[x] >> 16); this.write(values[x] >> 24);
      }
    }
  }

  // blackboxWriteTag2_3SVariable
  tag2_3SVariable(values) {
    const BITS_2 = 0, BITS_554 = 1, BITS_877 = 2, BITS_32 = 3;
    let selector = BITS_2;
    if (values[0] >= 256 || values[0] < -256 || values[1] >= 128 || values[1] < -128 || values[2] >= 128 || values[2] < -128) {
      selector = BITS_32;
    } else if (values[0] >= 16 || values[0] < -16 || values[1] >= 16 || values[1] < -16 || values[2] >= 8 || values[2] < -8) {
      selector = BITS_877;
    } else if (values[0] >= 2 || values[0] < -2 || values[1] >= 2 || values[1] < -2 || values[2] >= 2 || values[2] < -2) {
      selector = BITS_554;
    }
    switch (selector) {
      case BITS_2:
        this.write((selector << 6) | ((values[0] & 0x03) << 4) | ((values[1] & 0x03) << 2) | (values[2] & 0x03));
        break;
      case BITS_554:
        this.write((selector << 6) | ((values[0] & 0x1f) << 1) | ((values[1] & 0x1f) >> 4));
        this.write(((values[1] & 0x0f) << 4) | (values[2] & 0x0f));
        break;
      case BITS_877:
        this.write((selector << 6) | ((values[0] & 0xff) >> 2));
        this.write(((values[0] & 0x03) << 6) | ((values[1] & 0x7f) >> 1));
        this.write(((values[1] & 0x01) << 7) | (values[2] & 0x7f));
        break;
      default:
        this.sized(selector, values);
    }
  }

  // blackboxWriteTag8_4S16 (data version 2)
  tag8_4S16(values) {
    let selector = 0;
    for (let x = 3; x >= 0; x--) {
      selector <<= 2;
      if (values[x] === 0) selector |= 0;
      else if (values[x] < 8 && values[x] >= -8) selector |= 1;
      else if (values[x] < 128 && values[x] >= -128) selector |= 2;
      else selector |= 3;
    }
    this.write(selector);
    let nibbleIndex = 0;
    let buffer = 0;
    for (let x = 0; x < 4; x++, selector >>= 2) {
      switch (selector & 0x03) {
        case 0:
          break;
        case 1:
          if (nibbleIndex === 0) {
            buffer = (values[x] << 4) & 0xff;
            nibbleIndex = 1;
          } else {
            this.write(buffer | (values[x] & 0x0f));
            nibbleIndex = 0;
          }
          break;
        case 2:
          if (nibbleIndex === 0) this.write(values[x]);
          else {
            this.write(buffer | ((values[x] >> 4) & 0x0f));
            buffer = (values[x] << 4) & 0xff;
          }
          break;
        default:
          if (nibbleIndex === 0) {
            this.write(values[x] >> 8);
            this.write(values[x]);
          } else {
            this.write(buffer | ((values[x] >> 12) & 0x0f));
            this.write(values[x] >> 4);
            buffer = (values[x] << 4) & 0xff;
          }
      }
    }
    if (nibbleIndex === 1) this.write(buffer);
  }

  // blackboxWriteTag8_8SVB
  tag8_8SVB(values, count) {
    if (count === 1) {
      this.signedVB(values[0]);
      return;
    }
    let header = 0;
    for (let i = count - 1; i >= 0; i--) {
      header <<= 1;
      if (values[i] !== 0) header |= 1;
    }
    this.write(header);
    for (let i = 0; i < count; i++) if (values[i] !== 0) this.signedVB(values[i]);
  }
}

// Field table modelled on Betaflight's blackboxMainFields.
export function standardFields({ motors = 4, erpm = true, debug = 4, dYaw = false, unfilt = true, vbat = true } = {}) {
  const f = [];
  const add = (name, ip, ie, pp, pe, signed = 1) => f.push({ name, ip, ie, pp, pe, signed });
  add('loopIteration', PRED.ZERO, ENC.UNSIGNED_VB, PRED.INC, ENC.NULL, 0);
  add('time', PRED.ZERO, ENC.UNSIGNED_VB, PRED.STRAIGHT_LINE, ENC.SIGNED_VB, 0);
  for (let i = 0; i < 3; i++) add(`axisP[${i}]`, PRED.ZERO, ENC.SIGNED_VB, PRED.PREVIOUS, ENC.SIGNED_VB);
  for (let i = 0; i < 3; i++) add(`axisI[${i}]`, PRED.ZERO, ENC.SIGNED_VB, PRED.PREVIOUS, ENC.TAG2_3S32);
  for (let i = 0; i < (dYaw ? 3 : 2); i++) add(`axisD[${i}]`, PRED.ZERO, ENC.SIGNED_VB, PRED.PREVIOUS, ENC.SIGNED_VB);
  for (let i = 0; i < 3; i++) add(`axisF[${i}]`, PRED.ZERO, ENC.SIGNED_VB, PRED.PREVIOUS, ENC.SIGNED_VB);
  for (let i = 0; i < 3; i++) add(`rcCommand[${i}]`, PRED.ZERO, ENC.SIGNED_VB, PRED.PREVIOUS, ENC.TAG8_4S16);
  add('rcCommand[3]', PRED.ZERO, ENC.UNSIGNED_VB, PRED.PREVIOUS, ENC.TAG8_4S16, 0);
  for (let i = 0; i < 4; i++) add(`setpoint[${i}]`, PRED.ZERO, ENC.SIGNED_VB, PRED.PREVIOUS, ENC.TAG8_4S16);
  if (vbat) {
    add('vbatLatest', PRED.VBATREF, ENC.NEG_14BIT, PRED.PREVIOUS, ENC.TAG8_8SVB, 0);
    add('amperageLatest', PRED.ZERO, ENC.SIGNED_VB, PRED.PREVIOUS, ENC.TAG8_8SVB);
    add('rssi', PRED.ZERO, ENC.UNSIGNED_VB, PRED.PREVIOUS, ENC.TAG8_8SVB, 0);
  }
  for (let i = 0; i < 3; i++) add(`gyroADC[${i}]`, PRED.ZERO, ENC.SIGNED_VB, PRED.AVERAGE_2, ENC.SIGNED_VB);
  if (unfilt) for (let i = 0; i < 3; i++) add(`gyroUnfilt[${i}]`, PRED.ZERO, ENC.SIGNED_VB, PRED.AVERAGE_2, ENC.SIGNED_VB);
  for (let i = 0; i < 3; i++) add(`accSmooth[${i}]`, PRED.ZERO, ENC.SIGNED_VB, PRED.AVERAGE_2, ENC.SIGNED_VB);
  for (let i = 0; i < debug; i++) add(`debug[${i}]`, PRED.ZERO, ENC.SIGNED_VB, PRED.AVERAGE_2, ENC.SIGNED_VB);
  add('motor[0]', PRED.MINMOTOR, ENC.UNSIGNED_VB, PRED.AVERAGE_2, ENC.SIGNED_VB, 0);
  for (let i = 1; i < motors; i++) add(`motor[${i}]`, PRED.MOTOR_0, ENC.SIGNED_VB, PRED.AVERAGE_2, ENC.SIGNED_VB, 0);
  if (erpm) for (let i = 0; i < motors; i++) add(`eRPM[${i}]`, PRED.ZERO, ENC.UNSIGNED_VB, PRED.PREVIOUS, ENC.SIGNED_VB, 0);
  return f;
}

/**
 * Builds a complete log.
 * frames: array of objects { fieldName: int } (loopIteration and time required).
 * opts: { headers: {k: v}, iInterval, pInterval (denominator), fields, events: [{beforeFrame, type, bytes: [..]}],
 *         pFramePredictionBase: 'firmware' }
 */
export function writeLog(frames, opts = {}) {
  const fields = opts.fields ?? standardFields(opts.fieldOpts);
  const iInterval = opts.iInterval ?? 32;
  const pInterval = opts.pInterval ?? 1;
  const motorLow = opts.motorLow ?? 48;
  const vbatref = opts.vbatref ?? 4095;
  const w = new ByteWriter();
  const line = (k, v) => w.writeString(`H ${k}:${v}\n`);

  line('Product', 'Blackbox flight data recorder by Nicholas Sherlock');
  line('Data version', '2');
  line('I interval', String(iInterval));
  line('P interval', String(pInterval));
  line('P ratio', String(Math.floor(iInterval / pInterval)));
  line('Field I name', fields.map((f) => f.name).join(','));
  line('Field I signed', fields.map((f) => f.signed).join(','));
  line('Field I predictor', fields.map((f) => f.ip).join(','));
  line('Field I encoding', fields.map((f) => f.ie).join(','));
  line('Field P predictor', fields.map((f) => f.pp).join(','));
  line('Field P encoding', fields.map((f) => f.pe).join(','));
  line('Field S name', 'flightModeFlags,stateFlags,failsafePhase,rxSignalReceived,rxFlightChannelsValid');
  line('Field S signed', '0,0,0,0,0');
  line('Field S predictor', '0,0,0,0,0');
  line('Field S encoding', '1,1,1,1,1');
  line('Firmware type', 'Cleanflight');
  const headers = {
    'Firmware revision': 'Betaflight 4.5.1 (77d01ba3b) STM32F7X2',
    'Firmware date': 'Jan  1 2025 00:00:00',
    'Board information': 'TEST TESTBOARD',
    'Craft name': 'TESTQUAD',
    minthrottle: '1070',
    maxthrottle: '2000',
    gyro_scale: '0x3f800000',
    motorOutput: `${motorLow},2047`,
    vbatref: String(vbatref),
    looptime: '125',
    pid_process_denom: '1',
    ...opts.headers,
  };
  for (const [k, v] of Object.entries(headers)) line(k, v);

  const N = fields.length;
  const value = (frame, f) => frame[f.name] ?? 0;
  const hist = []; // logged frames, most recent last
  const motor0Idx = fields.findIndex((f) => f.name === 'motor[0]');

  const predictFor = (frameVals, i, pred, prev, prev2) => {
    switch (pred) {
      case PRED.ZERO: return 0;
      case PRED.PREVIOUS: return prev[i];
      case PRED.STRAIGHT_LINE: return 2 * prev[i] - prev2[i];
      case PRED.AVERAGE_2: return Math.trunc((prev[i] + prev2[i]) / 2);
      case PRED.MINMOTOR: return motorLow;
      case PRED.MOTOR_0: return frameVals[motor0Idx];
      case PRED.VBATREF: return vbatref;
      default: throw new Error(`writer: predictor ${pred} not supported`);
    }
  };

  const encodeFrame = (vals, isI, prev, prev2) => {
    const enc = fields.map((f) => (isI ? f.ie : f.pe));
    const pred = fields.map((f) => (isI ? f.ip : f.pp));
    const deltas = vals.map((v, i) => {
      if (pred[i] === PRED.INC) return 0;
      const p = predictFor(vals, i, pred[i], prev, prev2);
      return (v - p) | 0;
    });
    let i = 0;
    while (i < N) {
      if (pred[i] === PRED.INC) {
        i++;
        continue;
      }
      switch (enc[i]) {
        case ENC.SIGNED_VB: w.signedVB(deltas[i]); i++; break;
        case ENC.UNSIGNED_VB: w.unsignedVB(deltas[i]); i++; break;
        case ENC.NEG_14BIT: w.unsignedVB((-deltas[i]) & 0x3fff); i++; break;
        case ENC.NULL: i++; break;
        case ENC.TAG2_3S32: w.tag2_3S32(deltas.slice(i, i + 3)); i += 3; break;
        case ENC.TAG2_3SVARIABLE: w.tag2_3SVariable(deltas.slice(i, i + 3)); i += 3; break;
        case ENC.TAG8_4S16: w.tag8_4S16(deltas.slice(i, i + 4)); i += 4; break;
        case ENC.TAG8_8SVB: {
          let j = i + 1;
          while (j < i + 8 && j < N && enc[j] === ENC.TAG8_8SVB) j++;
          w.tag8_8SVB(deltas.slice(i, j), j - i);
          i = j;
          break;
        }
        default: throw new Error(`writer: encoding ${enc[i]} not supported`);
      }
    }
  };

  const events = [...(opts.events ?? [])];
  for (let k = 0; k < frames.length; k++) {
    for (const ev of events.filter((e) => e.beforeFrame === k)) {
      w.write('E'.charCodeAt(0));
      for (const b of ev.bytes) w.write(b);
      if (ev.resetHistory) hist.length = 0;
    }
    const fr = frames[k];
    const vals = fields.map((f) => value(fr, f) | 0);
    const iter = fr.loopIteration;
    const isI = iter % iInterval === 0 || hist.length === 0 || fr.forceI;
    if (!isI && (pInterval === 0 || (iter % iInterval) % pInterval !== 0)) {
      continue; // firmware would not log this iteration
    }
    if (isI) {
      w.write('I'.charCodeAt(0));
      encodeFrame(vals, true, null, null);
      hist.length = 0;
      hist.push(vals, vals);
    } else {
      w.write('P'.charCodeAt(0));
      encodeFrame(vals, false, hist[hist.length - 1], hist[hist.length - 2]);
      hist.push(vals);
      if (hist.length > 2) hist.shift();
    }
    if (opts.slowEvery && k % opts.slowEvery === 0) {
      w.write('S'.charCodeAt(0));
      for (let s = 0; s < 5; s++) w.unsignedVB(s === 0 ? 1 : 0);
    }
  }
  if (opts.endEvent !== false) {
    w.write('E'.charCodeAt(0));
    w.write(255);
    w.writeString('End of log');
    w.write(0);
  }
  return w.bytes();
}

export function concatBytes(...arrays) {
  const total = arrays.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const a of arrays) {
    out.set(a, o);
    o += a.length;
  }
  return out;
}
