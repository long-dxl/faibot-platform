// SPDX-License-Identifier: Apache-2.0
// EC.F.6 (bridge): fuzz khung giao thức bridge (văn bản và nhị phân FBR1) và URL bridge. Bất biến: chỉ ném
// `BridgeProtocolError` (không TypeError, RangeError...), không treo, khung nhận được mã hoá lại ra cùng giá trị;
// `checkBridgeUrl` không bao giờ ném, nhận thì URL đúng chuẩn và không lộ URL trong lỗi.
import { describe, expect, it, vi } from 'vitest';
import { byName, ec, fuzzParams, noCrash, prototypeGuard } from '../../../tooling/ec/index.ts';
import { fc, jsonMutant, jsonTextMutant } from '../../../tooling/ec/fuzz.ts';
import { checkBridgeUrl } from './bridge-url.ts';
import {
  decodeBinary,
  decodeText,
  encodeActions,
  encodeObs,
  encodeText,
  parseSpec,
  type EncodedImage,
  BridgeProtocolError,
} from './protocol.ts';

// Mỗi đích 10.000 ca: trên máy chậm vượt hạn 5 s mặc định.
vi.setConfig({ testTimeout: 30_000 });

const accept = byName('BridgeProtocolError');

const SPEC = {
  policyType: 'act',
  stateNames: ['a.pos', 'b.pos'],
  actionNames: ['a.pos', 'b.pos'],
  cameras: [{ name: 'front', width: 2, height: 2 }],
  chunkSize: 10,
  nActionSteps: 5,
  fps: 30,
  needsTask: false,
};

const TEXTS: readonly unknown[] = [
  { type: 'hello', v: 1, key: 'khoa-chia-se' },
  { type: 'hello', v: 1, token: 'tok.en.sig' },
  {
    type: 'welcome',
    v: 1,
    token: 'tok',
    expiresAtMs: 1_000_000,
    spec: SPEC,
    maxMessageBytes: 1 << 20,
  },
  { type: 'reset', v: 1, seq: 3 },
  { type: 'pong', v: 1, seq: 4 },
  { type: 'error', v: 1, seq: 5, code: 'policy.busy', message: 'bận' },
];

const IMAGES: EncodedImage[] = [
  { name: 'front', encoding: 'raw', width: 2, height: 2, data: new Uint8Array(12).fill(7) },
  {
    name: 'wrist',
    encoding: 'jpeg',
    width: 4,
    height: 4,
    data: Uint8Array.from([0xff, 0xd8, 1, 2, 3]),
  },
];
const FRAMES: readonly Uint8Array[] = [
  encodeObs({
    seq: 1,
    tick: 2,
    tMs: 33.333,
    state: Float32Array.from([0.5, -1.25]),
    images: IMAGES,
    task: 'gắp',
  }),
  encodeObs({ seq: 9, tick: 0, tMs: 0, state: new Float32Array(0), images: [] }),
  encodeActions({
    seq: 1,
    tick: 2,
    steps: 2,
    actionDim: 3,
    inferenceMs: 12.5,
    actions: Float32Array.from([1, 2, 3, 4, 5, 6]),
  }),
];

/** Khung nhị phân đột biến: lật byte, cắt cụt, chèn byte, sửa phần đầu JSON, hoặc byte bất kỳ. */
function frameMutant(valid: Uint8Array): fc.Arbitrary<Uint8Array> {
  const len = valid.length;
  return fc.oneof(
    {
      weight: 4,
      arbitrary: fc
        .array(fc.tuple(fc.nat({ max: len - 1 }), fc.integer({ min: 0, max: 255 })), {
          minLength: 1,
          maxLength: 4,
        })
        .map((ed) => {
          const o = valid.slice();
          for (const [i, b] of ed) o[i] = b;
          return o;
        }),
    },
    { weight: 2, arbitrary: fc.nat({ max: len }).map((n) => valid.slice(0, n)) },
    {
      weight: 2,
      arbitrary: fc
        .tuple(fc.nat({ max: len }), fc.uint8Array({ minLength: 1, maxLength: 16 }))
        .map(([i, ins]) => {
          const o = new Uint8Array(len + ins.length);
          o.set(valid.subarray(0, i));
          o.set(ins, i);
          o.set(valid.subarray(i), i + ins.length);
          return o;
        }),
    },
    {
      // sửa phần đầu JSON rồi đóng khung lại đúng độ dài và đệm: tới được các kiểm trường phía sau
      weight: 4,
      arbitrary: jsonMutant(
        JSON.parse(
          new TextDecoder().decode(
            valid.subarray(8, 8 + new DataView(valid.buffer, valid.byteOffset).getUint32(4, true)),
          ),
        ) as unknown,
        { maxOps: 2 },
      ).map((h) => {
        const hl = new DataView(valid.buffer, valid.byteOffset).getUint32(4, true);
        const body = valid.subarray(8 + hl);
        let head = new TextEncoder().encode(JSON.stringify(h) ?? 'null');
        const pad = (4 - ((8 + head.length) % 4)) % 4;
        const padded = new Uint8Array(head.length + pad).fill(0x20);
        padded.set(head);
        head = padded;
        const o = new Uint8Array(8 + head.length + body.length);
        o.set(valid.subarray(0, 4));
        new DataView(o.buffer).setUint32(4, head.length, true);
        o.set(head, 8);
        o.set(body, 8 + head.length);
        return o;
      }),
    },
    { weight: 1, arbitrary: fc.uint8Array({ maxLength: 64 }) },
    {
      weight: 1,
      arbitrary: fc
        .uint8Array({ maxLength: 64 })
        .map((b) => Uint8Array.from([0x46, 0x42, 0x52, 0x31, ...b])),
    },
  );
}

describe('EC.F.6 (fuzz JSON và khung nhị phân): bridge', () => {
  it(
    ec(
      'EC.F.6',
      'decodeText: 10.000 ca đột biến, chỉ ném BridgeProtocolError, nhận được thì mã hoá lại giải mã ra cùng giá trị',
    ),
    () => {
      fc.assert(
        fc.property(
          fc.constantFrom(...TEXTS).chain((t) => jsonTextMutant(t)),
          (text) => {
            const clean = prototypeGuard();
            const out = noCrash(() => decodeText(text), accept);
            clean();
            if (!out.ok) return;
            expect(decodeText(encodeText(out.value))).toEqual(out.value);
          },
        ),
        fuzzParams('EC.F.6'),
      );
    },
  );

  it(
    ec('EC.F.6', 'parseSpec: 5.000 spec đột biến (có NaN, vô cực) chỉ ném BridgeProtocolError'),
    () => {
      fc.assert(
        fc.property(jsonMutant(SPEC, { nonJson: true }), (raw) => {
          noCrash(() => parseSpec(raw), accept);
        }),
        fuzzParams('EC.F.6', 0.5),
      );
    },
  );

  it(
    ec(
      'EC.F.6',
      'decodeBinary: 10.000 khung nhị phân đột biến, chỉ ném BridgeProtocolError, nhận được thì kích thước khớp phần đầu',
    ),
    () => {
      fc.assert(
        fc.property(
          fc.constantFrom(...FRAMES).chain((f) => frameMutant(f)),
          (frame) => {
            const out = noCrash(() => decodeBinary(frame), accept);
            if (!out.ok) return;
            const m = out.value;
            if (m.type === 'actions') {
              expect(m.actions.length).toBe(m.steps * m.actionDim);
              expect(m.actions.every((x) => Number.isFinite(x))).toBe(true);
            } else {
              for (const im of m.images)
                expect(
                  im.encoding === 'raw' ? im.data.length === im.width * im.height * 3 : true,
                ).toBe(true);
            }
          },
        ),
        fuzzParams('EC.F.6'),
      );
    },
  );

  const URLS = [
    'wss://lab.tail1234.ts.net/ws',
    'wss://job-abc.hf.jobs/ws',
    'ws://localhost:8765/ws',
    'ws://127.0.0.1:8765/ws',
  ];
  const urlMutant = fc.constantFrom(...URLS).chain((u) =>
    fc.oneof(
      {
        weight: 5,
        arbitrary: fc
          .tuple(fc.nat({ max: u.length }), fc.string({ maxLength: 6 }), fc.nat({ max: 4 }))
          .map(([i, s, d]) => u.slice(0, i) + s + u.slice(Math.min(u.length, i + d))),
      },
      { weight: 2, arbitrary: fc.nat({ max: u.length }).map((n) => u.slice(0, n)) },
      {
        weight: 2,
        arbitrary: fc.webUrl({
          validSchemes: ['ws', 'wss', 'http', 'https'],
          withQueryParameters: true,
          withFragments: true,
        }),
      },
      { weight: 1, arbitrary: fc.string({ maxLength: 40 }) },
      { weight: 1, arbitrary: fc.constant(u) },
    ),
  );

  it(
    ec(
      'EC.F.6',
      'checkBridgeUrl: 10.000 chuỗi bất kỳ, không ném, nhận thì đúng chuẩn, lỗi không lộ URL',
    ),
    () => {
      fc.assert(
        fc.property(urlMutant, (url) => {
          const p = noCrash(
            () => checkBridgeUrl(url),
            () => false,
          );
          if (!p.ok) return;
          if (p.value !== null) {
            expect(p.value.code).toBe('runtime.invalid_argument');
            if (url.length > 6) expect(JSON.stringify(p.value)).not.toContain(url);
            return;
          }
          const u = new URL(url);
          expect(u.href).toBe(url);
          expect(u.pathname).toBe('/ws');
          expect(u.username + u.password + u.search + u.hash).toBe('');
          expect(u.protocol === 'wss:' || ['localhost', '127.0.0.1'].includes(u.hostname)).toBe(
            true,
          );
        }),
        fuzzParams('EC.F.6'),
      );
    },
  );

  // Lỗi sản phẩm fuzz tìm ra (25/11/2026), đã sửa trong lane này: `decodeText` từng nhận chuỗi có surrogate
  // lẻ (`\udec2`), còn `encodeText` từ chối chuỗi đó ('chuỗi UTF-16 hỏng'), nên giá trị đọc được không gửi lại được.
  it(
    ec('EC.F.6', 'decodeText từ chối token có surrogate lẻ (cùng phép kiểm với encodeText)'),
    () => {
      expect(() => decodeText('{"type":"hello","v":1,"token":"a\\udec2"}')).toThrow(
        BridgeProtocolError,
      );
    },
  );

  it(ec('EC.F.6', 'decodeText từ chối khoá có surrogate lẻ, nhận cặp surrogate hợp lệ'), () => {
    expect(() => decodeText('{"type":"hello","v":1,"token":"a","\\udec2":1}')).toThrow(
      BridgeProtocolError,
    );
    expect(() => decodeText('{"type":"hello","v":1,"token":"a\\ud83d\\ude00"}')).not.toThrow();
  });
});
