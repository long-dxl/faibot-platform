// SPDX-License-Identifier: Apache-2.0
// T6.0: cùng bộ thông điệp mẫu với phía Python (`services/policy-bridge/protocol-fixtures/`), đọc và ghi giống
// nhau từng byte; thông điệp sai phiên bản bị từ chối.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BridgeProtocolError,
  decodeBinary,
  decodeText,
  encodeActions,
  encodeObs,
  encodeText,
  round3,
  type EncodedImage,
} from './protocol.ts';

const DIR = join(import.meta.dirname, '../../../services/policy-bridge/protocol-fixtures');

type Fixture = {
  name: string;
  kind: 'text' | 'binary';
  hex: string;
  value?: Record<string, unknown>;
  reject?: string;
};

const fixtures: Fixture[] = readdirSync(DIR)
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((f) => JSON.parse(readFileSync(join(DIR, f), 'utf8')) as Fixture);

function fromHex(h: string): Uint8Array {
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(2 * i, 2 * i + 2), 16);
  return out;
}

function toHex(b: Uint8Array): string {
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function decodeValue(f: Fixture): unknown {
  const raw = fromHex(f.hex);
  if (f.kind === 'text') return decodeText(new TextDecoder().decode(raw));
  const m = decodeBinary(raw);
  if (m.type === 'obs') {
    return {
      type: 'obs',
      seq: m.seq,
      tick: m.tick,
      tMs: m.tMs,
      state: [...m.state],
      images: m.images.map((i) => ({
        name: i.name,
        encoding: i.encoding,
        width: i.width,
        height: i.height,
        dataHex: toHex(i.data),
      })),
      ...(m.task !== undefined ? { task: m.task } : {}),
    };
  }
  const rows: number[][] = [];
  for (let s = 0; s < m.steps; s++)
    rows.push([...m.actions.subarray(s * m.actionDim, (s + 1) * m.actionDim)]);
  return {
    type: 'actions',
    seq: m.seq,
    tick: m.tick,
    steps: m.steps,
    actionDim: m.actionDim,
    inferenceMs: m.inferenceMs,
    actions: rows,
  };
}

type ObsValue = {
  type: 'obs';
  seq: number;
  tick: number;
  tMs: number;
  state: number[];
  images: {
    name: string;
    encoding: EncodedImage['encoding'];
    width: number;
    height: number;
    dataHex: string;
  }[];
  task?: string;
};

type ActionsValue = {
  type: 'actions';
  seq: number;
  tick: number;
  steps: number;
  actionDim: number;
  inferenceMs: number;
  actions: number[][];
};

function encodeValue(f: Fixture): Uint8Array {
  if (f.kind === 'text')
    return new TextEncoder().encode(encodeText(decodeText(JSON.stringify(f.value))));
  const v = f.value as ObsValue | ActionsValue;
  if (v.type === 'obs') {
    return encodeObs({
      seq: v.seq,
      tick: v.tick,
      tMs: v.tMs,
      state: Float32Array.from(v.state),
      images: v.images.map((i) => ({ ...i, data: fromHex(i.dataHex) })),
      ...(v.task !== undefined ? { task: v.task } : {}),
    });
  }
  return encodeActions({ ...v, actions: Float32Array.from(v.actions.flat()) });
}

describe('T6.0 giao thức bridge: bộ mẫu chung với Python', () => {
  it('có đủ mẫu hợp lệ và mẫu phải từ chối', () => {
    expect(fixtures.filter((f) => f.value !== undefined).length).toBeGreaterThanOrEqual(10);
    expect(fixtures.filter((f) => f.reject !== undefined).length).toBeGreaterThanOrEqual(8);
    expect(fixtures.some((f) => f.reject === 'version_mismatch')).toBe(true);
  });

  for (const f of fixtures.filter((x) => x.value !== undefined)) {
    it(`đọc và ghi giống nhau: ${f.name}`, () => {
      expect(decodeValue(f)).toEqual(f.value);
      expect(toHex(encodeValue(f))).toBe(f.hex);
    });
  }

  for (const f of fixtures.filter((x) => x.reject !== undefined)) {
    it(`từ chối: ${f.name} → ${f.reject}`, () => {
      const raw = fromHex(f.hex);
      let err: unknown;
      try {
        if (f.kind === 'text') decodeText(new TextDecoder().decode(raw));
        else decodeBinary(raw);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(BridgeProtocolError);
      expect((err as BridgeProtocolError).close).toBe(f.reject);
    });
  }

  it('round3 như Python; phần đầu luôn đệm 4 byte', () => {
    expect(round3(Number('1767225600123.4567'))).toBe(Number('1767225600123.457'));
    expect(round3(1.0005)).toBe(1.001);
    for (let n = 0; n < 8; n++) {
      const raw = encodeObs({
        seq: n,
        tick: 0,
        tMs: 0,
        state: new Float32Array(n),
        images: [],
        task: 'x'.repeat(n),
      });
      const hLen = new DataView(raw.buffer).getUint32(4, true);
      expect((8 + hLen) % 4).toBe(0);
    }
  });

  it('từ chối chuỗi có surrogate lẻ và số không hữu hạn khi mã hoá', () => {
    expect(() =>
      encodeObs({ seq: 0, tick: 0, tMs: 0, state: new Float32Array(), images: [], task: '\ud800' }),
    ).toThrow(BridgeProtocolError);
    expect(() =>
      encodeObs({ seq: 0, tick: 0, tMs: Number.NaN, state: new Float32Array(), images: [] }),
    ).toThrow(BridgeProtocolError);
  });
});
