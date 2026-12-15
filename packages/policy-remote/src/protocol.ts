// SPDX-License-Identifier: Apache-2.0
// Mã hoá và giải mã thông điệp giao thức bridge v1 (C13). Thuần dữ liệu, không I/O.
// Mã hoá chuẩn để ra cùng byte với phía Python (`services/policy-bridge/src/policy_bridge/protocol.py`, T6.0):
// JSON không khoảng trắng, khoá theo thứ tự của đặc tả; khung nhị phân "FBR1" + u32 LE + phần đầu đệm dấu cách.
import {
  BRIDGE_BINARY_MAGIC,
  BRIDGE_ERROR_CODES,
  BRIDGE_IMAGE_ENCODINGS,
  BRIDGE_MAX_HEADER_BYTES,
  BRIDGE_PROTOCOL_VERSION,
  type BridgeActionsHeader,
  type BridgeCloseReason,
  type BridgeImageEncoding,
  type BridgeObsHeader,
  type BridgeTextMessage,
  type PolicySpec,
} from '@faibotic/contracts';

/** Thông điệp sai dạng; `close` là mã đóng bên nhận dùng. */
export class BridgeProtocolError extends Error {
  readonly close: BridgeCloseReason;
  constructor(message: string, close: BridgeCloseReason = 'protocol_error') {
    super(message);
    this.name = 'BridgeProtocolError';
    this.close = close;
  }
}

const MAGIC = new TextEncoder().encode(BRIDGE_BINARY_MAGIC);
const utf8 = new TextEncoder();
const utf8d = new TextDecoder('utf-8', { fatal: true });

/** Surrogate lẻ (chế độ `u` gộp cặp hợp lệ thành một code point, nên chỉ surrogate lẻ còn khớp `Cs`). */
const LONE_SURROGATE = /\p{Cs}/u;

/** `true` nếu chuỗi có surrogate lẻ; `encodeText` và `decodeText` dùng chung phép kiểm này. */
function hasLoneSurrogate(v: string): boolean {
  return LONE_SURROGATE.test(v);
}

/** Làm tròn 3 chữ số thập phân; Python làm đúng phép này. */
export function round3(x: number): number {
  if (!Number.isFinite(x)) throw new BridgeProtocolError('số không hữu hạn');
  return Math.round(x * 1000) / 1000;
}

/** JSON chuẩn của một object đã dựng đúng thứ tự khoá. Từ chối surrogate lẻ (Python cũng từ chối). */
export function dumps(obj: unknown): string {
  const s = JSON.stringify(obj, (_k, v: unknown) => {
    if (typeof v === 'number' && !Number.isFinite(v))
      throw new BridgeProtocolError('số không hữu hạn');
    if (typeof v === 'string' && hasLoneSurrogate(v))
      throw new BridgeProtocolError('chuỗi UTF-16 hỏng');
    return v;
  });
  return s;
}

/** Chữ ký policy theo đúng thứ tự khoá của đặc tả. */
export function canonicalSpec(s: PolicySpec): PolicySpec {
  return {
    policyType: s.policyType,
    stateNames: [...s.stateNames],
    actionNames: [...s.actionNames],
    cameras: s.cameras.map((c) => ({ name: c.name, width: c.width, height: c.height })),
    chunkSize: s.chunkSize,
    nActionSteps: s.nActionSteps,
    fps: s.fps,
    needsTask: s.needsTask,
  };
}

const v = BRIDGE_PROTOCOL_VERSION;

/** `hello` bằng khoá chia sẻ. */
export function helloKey(key: string): string {
  return dumps({ type: 'hello', v, key });
}

/** `hello` bằng token phiên. */
export function helloToken(token: string): string {
  return dumps({ type: 'hello', v, token });
}

/** Thông điệp văn bản chỉ có `seq`. */
export function seqMessage(type: 'reset' | 'reset_ok' | 'ping' | 'pong', seq: number): string {
  return dumps({ type, v, seq });
}

/** Mã hoá lại một thông điệp văn bản đã có (giữ thứ tự khoá của đặc tả). */
export function encodeText(m: BridgeTextMessage): string {
  switch (m.type) {
    case 'hello':
      return 'key' in m ? helloKey(m.key) : helloToken(m.token);
    case 'welcome':
      return dumps({
        type: 'welcome',
        v,
        token: m.token,
        expiresAtMs: m.expiresAtMs,
        spec: canonicalSpec(m.spec),
        maxMessageBytes: m.maxMessageBytes,
      });
    case 'error':
      return dumps({ type: 'error', v, seq: m.seq, code: m.code, message: m.message });
    default:
      return seqMessage(m.type, m.seq);
  }
}

// ------------------------------------------------------------ kiểm trường

type Obj = Record<string, unknown>;

function isObj(x: unknown): x is Obj {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function checkVersion(o: Obj): void {
  if (o['v'] !== BRIDGE_PROTOCOL_VERSION) {
    throw new BridgeProtocolError('sai phiên bản giao thức', 'version_mismatch');
  }
}

function str(o: Obj, k: string): string {
  const x = o[k];
  if (typeof x !== 'string') throw new BridgeProtocolError(`${k} phải là chuỗi`);
  return x;
}

function uint(o: Obj, k: string): number {
  const x = o[k];
  if (typeof x !== 'number' || !Number.isSafeInteger(x) || x < 0) {
    throw new BridgeProtocolError(`${k} phải là số nguyên không âm`);
  }
  return x;
}

function num(o: Obj, k: string): number {
  const x = o[k];
  if (typeof x !== 'number' || !Number.isFinite(x))
    throw new BridgeProtocolError(`${k} phải là số`);
  return x;
}

function strList(o: Obj, k: string): string[] {
  const x = o[k];
  if (!Array.isArray(x) || !x.every((e) => typeof e === 'string')) {
    throw new BridgeProtocolError(`${k} phải là mảng chuỗi`);
  }
  return x;
}

/** Đọc `PolicySpec` từ JSON, kiểm từng trường. */
export function parseSpec(x: unknown): PolicySpec {
  if (!isObj(x)) throw new BridgeProtocolError('spec không phải object');
  const cams = x['cameras'];
  if (!Array.isArray(cams)) throw new BridgeProtocolError('spec.cameras sai dạng');
  const needsTask = x['needsTask'];
  if (typeof needsTask !== 'boolean') throw new BridgeProtocolError('needsTask phải là true/false');
  return {
    policyType: str(x, 'policyType'),
    stateNames: strList(x, 'stateNames'),
    actionNames: strList(x, 'actionNames'),
    cameras: cams.map((c: unknown) => {
      if (!isObj(c)) throw new BridgeProtocolError('camera sai dạng');
      return { name: str(c, 'name'), width: uint(c, 'width'), height: uint(c, 'height') };
    }),
    chunkSize: uint(x, 'chunkSize'),
    nActionSteps: uint(x, 'nActionSteps'),
    fps: num(x, 'fps'),
    needsTask,
  };
}

/** Từ chối mọi chuỗi (giá trị hay khoá) có surrogate lẻ: `encodeText` không gửi lại được chuỗi đó. */
function rejectLoneSurrogates(x: unknown): void {
  if (typeof x === 'string') {
    if (hasLoneSurrogate(x)) throw new BridgeProtocolError('chuỗi UTF-16 hỏng');
  } else if (Array.isArray(x)) {
    for (const e of x) rejectLoneSurrogates(e);
  } else if (isObj(x)) {
    for (const [k, v] of Object.entries(x)) {
      rejectLoneSurrogates(k);
      rejectLoneSurrogates(v);
    }
  }
}

/** Giải mã khung văn bản; kiểm `v`, `type` và trường của từng loại. */
export function decodeText(data: string): BridgeTextMessage {
  let o: unknown;
  try {
    o = JSON.parse(data);
  } catch {
    throw new BridgeProtocolError('JSON sai dạng');
  }
  if (!isObj(o)) throw new BridgeProtocolError('thông điệp không phải object');
  rejectLoneSurrogates(o);
  checkVersion(o);
  switch (o['type']) {
    case 'hello': {
      const hasKey = 'key' in o;
      if (hasKey === 'token' in o) {
        throw new BridgeProtocolError('hello cần đúng một trong key hoặc token', 'unauthorized');
      }
      return hasKey
        ? { type: 'hello', v, key: str(o, 'key') }
        : { type: 'hello', v, token: str(o, 'token') };
    }
    case 'welcome':
      return {
        type: 'welcome',
        v,
        token: str(o, 'token'),
        expiresAtMs: uint(o, 'expiresAtMs'),
        spec: parseSpec(o['spec']),
        maxMessageBytes: uint(o, 'maxMessageBytes'),
      };
    case 'reset':
    case 'reset_ok':
    case 'ping':
    case 'pong':
      return { type: o['type'], v, seq: uint(o, 'seq') };
    case 'error': {
      const code = o['code'];
      const known = BRIDGE_ERROR_CODES.find((c) => c === code);
      if (known === undefined) throw new BridgeProtocolError('mã lỗi lạ');
      return { type: 'error', v, seq: uint(o, 'seq'), code: known, message: str(o, 'message') };
    }
    default:
      throw new BridgeProtocolError('loại thông điệp lạ');
  }
}

// ------------------------------------------------------------ nhị phân

/** Một ảnh đã mã hoá trong `obs`. */
export interface EncodedImage {
  readonly name: string;
  readonly encoding: BridgeImageEncoding;
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/** Quan sát đã giải mã từ khung `obs`. */
export interface ObsMessage {
  readonly type: 'obs';
  readonly seq: number;
  readonly tick: number;
  readonly tMs: number;
  readonly state: Float32Array;
  readonly images: readonly EncodedImage[];
  readonly task?: string;
}

/** Cụm đã giải mã từ khung `actions`. */
export interface ActionsMessage {
  readonly type: 'actions';
  readonly seq: number;
  readonly tick: number;
  readonly steps: number;
  readonly actionDim: number;
  readonly inferenceMs: number;
  /** `steps * actionDim`, xếp theo bước rồi theo khớp. */
  readonly actions: Float32Array;
}

function envelope(header: object, payloadParts: readonly Uint8Array[]): Uint8Array {
  let h = utf8.encode(dumps(header));
  const pad = (4 - ((8 + h.length) % 4)) % 4;
  if (pad > 0) {
    const padded = new Uint8Array(h.length + pad);
    padded.set(h);
    padded.fill(0x20, h.length);
    h = padded;
  }
  if (h.length > BRIDGE_MAX_HEADER_BYTES) throw new BridgeProtocolError('phần đầu quá lớn');
  const payloadLen = payloadParts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(8 + h.length + payloadLen);
  out.set(MAGIC, 0);
  new DataView(out.buffer).setUint32(4, h.length, true);
  out.set(h, 8);
  let off = 8 + h.length;
  for (const p of payloadParts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function f32le(a: Float32Array): Uint8Array {
  const out = new Uint8Array(a.length * 4);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < a.length; i++) dv.setFloat32(i * 4, a[i] ?? 0, true);
  return out;
}

function readF32le(bytes: Uint8Array, offset: number, count: number): Float32Array {
  const dv = new DataView(bytes.buffer, bytes.byteOffset + offset, count * 4);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) out[i] = dv.getFloat32(i * 4, true);
  return out;
}

/** Mã hoá khung `obs`. */
export function encodeObs(m: Omit<ObsMessage, 'type'>): Uint8Array {
  const header: BridgeObsHeader = {
    type: 'obs',
    v,
    seq: m.seq,
    tick: m.tick,
    tMs: round3(m.tMs),
    state: m.state.length,
    images: m.images.map((im) => ({
      name: im.name,
      encoding: im.encoding,
      width: im.width,
      height: im.height,
      bytes: im.data.length,
    })),
    ...(m.task !== undefined ? { task: m.task } : {}),
  };
  return envelope(header, [f32le(m.state), ...m.images.map((im) => im.data)]);
}

/** Mã hoá khung `actions` (phía bridge; dùng trong test và bridge giả). */
export function encodeActions(m: Omit<ActionsMessage, 'type'>): Uint8Array {
  if (m.actions.length !== m.steps * m.actionDim) throw new BridgeProtocolError('actions sai cỡ');
  const header: BridgeActionsHeader = {
    type: 'actions',
    v,
    seq: m.seq,
    tick: m.tick,
    steps: m.steps,
    actionDim: m.actionDim,
    inferenceMs: round3(m.inferenceMs),
  };
  return envelope(header, [f32le(m.actions)]);
}

/** Giải mã khung nhị phân. */
export function decodeBinary(data: Uint8Array): ObsMessage | ActionsMessage {
  if (data.length < 8 || MAGIC.some((b, i) => data[i] !== b)) {
    throw new BridgeProtocolError('khung nhị phân sai dấu hiệu');
  }
  const hLen = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(4, true);
  if (hLen === 0 || hLen > BRIDGE_MAX_HEADER_BYTES || 8 + hLen > data.length) {
    throw new BridgeProtocolError('độ dài phần đầu sai');
  }
  if ((8 + hLen) % 4 !== 0) throw new BridgeProtocolError('phần đầu chưa đệm đủ');
  let h: unknown;
  try {
    h = JSON.parse(utf8d.decode(data.subarray(8, 8 + hLen)));
  } catch {
    throw new BridgeProtocolError('phần đầu JSON sai dạng');
  }
  if (!isObj(h)) throw new BridgeProtocolError('phần đầu không phải object');
  checkVersion(h);
  const payloadOff = 8 + hLen;
  const payloadLen = data.length - payloadOff;
  if (h['type'] === 'actions') {
    const steps = uint(h, 'steps');
    const actionDim = uint(h, 'actionDim');
    if (payloadLen !== 4 * steps * actionDim) {
      throw new BridgeProtocolError('độ dài payload không khớp phần đầu');
    }
    const actions = readF32le(data, payloadOff, steps * actionDim);
    if (!actions.every((x) => Number.isFinite(x))) {
      throw new BridgeProtocolError('actions có NaN hoặc vô cực');
    }
    return {
      type: 'actions',
      seq: uint(h, 'seq'),
      tick: uint(h, 'tick'),
      steps,
      actionDim,
      inferenceMs: num(h, 'inferenceMs'),
      actions,
    };
  }
  if (h['type'] === 'obs') {
    const nState = uint(h, 'state');
    const imgs = h['images'];
    if (!Array.isArray(imgs)) throw new BridgeProtocolError('images sai dạng');
    const task = h['task'];
    if (task !== undefined && typeof task !== 'string')
      throw new BridgeProtocolError('task sai dạng');
    let off = payloadOff + 4 * nState;
    const images: EncodedImage[] = [];
    for (const im of imgs as unknown[]) {
      if (!isObj(im)) throw new BridgeProtocolError('ảnh sai dạng');
      const encoding = BRIDGE_IMAGE_ENCODINGS.find((e) => e === im['encoding']);
      if (encoding === undefined) throw new BridgeProtocolError('encoding ảnh lạ');
      const n = uint(im, 'bytes');
      const width = uint(im, 'width');
      const height = uint(im, 'height');
      if (encoding === 'raw' && n !== width * height * 3)
        throw new BridgeProtocolError('ảnh raw sai cỡ');
      images.push({
        name: str(im, 'name'),
        encoding,
        width,
        height,
        data: data.slice(off, off + n),
      });
      off += n;
    }
    if (off !== data.length) throw new BridgeProtocolError('độ dài payload không khớp phần đầu');
    return {
      type: 'obs',
      seq: uint(h, 'seq'),
      tick: uint(h, 'tick'),
      tMs: num(h, 'tMs'),
      state: readF32le(data, payloadOff, nState),
      images,
      ...(typeof task === 'string' ? { task } : {}),
    };
  }
  throw new BridgeProtocolError('loại khung nhị phân lạ');
}
