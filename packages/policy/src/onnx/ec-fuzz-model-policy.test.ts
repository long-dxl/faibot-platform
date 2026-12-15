// SPDX-License-Identifier: Apache-2.0
// EC.F.6 (model.policy.json): fuzz `parsePolicySpec` và `parsePathsInfo` (trả lời Hub). Bất biến: chỉ ném
// `PolicyError` mã `policy.*`; nhận được thì spec thoả ràng buộc (số nguyên dương, nActionSteps ≤ chunkSize...).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { byCode, ec, fuzzParams, noCrash, prototypeGuard } from '../../../../tooling/ec/index.ts';
import { fc, jsonMutant, jsonTextMutant } from '../../../../tooling/ec/fuzz.ts';
import { parsePolicySpec } from '../spec.ts';
import { parsePathsInfo } from './model-cache.ts';

// Mỗi đích 10.000 ca: trên máy chậm vượt hạn 5 s mặc định.
vi.setConfig({ testTimeout: 30_000 });

const SAMPLE = JSON.parse(
  readFileSync(
    join(import.meta.dirname, '../../../../tools/export-onnx/tiny/tiny-act.policy.json'),
    'utf8',
  ),
) as unknown;

describe('EC.F.6 (fuzz JSON): model.policy.json', () => {
  it(
    ec(
      'EC.F.6',
      'parsePolicySpec: 10.000 ca đột biến, chỉ ném PolicyError policy.*, nhận được thì spec hợp lệ',
    ),
    () => {
      fc.assert(
        fc.property(jsonMutant(SAMPLE, { nonJson: true }), (raw) => {
          const clean = prototypeGuard();
          const out = noCrash(() => parsePolicySpec(raw), byCode('policy.'));
          clean();
          if (!out.ok) return;
          const s = out.value;
          for (const n of [s.chunkSize, s.nActionSteps, s.fps])
            expect(Number.isSafeInteger(n) && n > 0).toBe(true);
          expect(s.nActionSteps).toBeLessThanOrEqual(s.chunkSize);
          expect(s.stateNames.length).toBeGreaterThan(0);
          expect(s.actionNames.length).toBeGreaterThan(0);
          for (const c of s.cameras) expect(c.name).toMatch(/^[A-Za-z0-9_]+$/);
        }),
        fuzzParams('EC.F.6'),
      );
    },
  );

  it(
    ec(
      'EC.F.6',
      'parsePolicySpec trên văn bản JSON đột biến (cắt, lật ký tự): chỉ JSON.parse lỗi hoặc PolicyError (5.000 ca)',
    ),
    () => {
      fc.assert(
        fc.property(jsonTextMutant(SAMPLE), (text) => {
          let raw: unknown;
          try {
            raw = JSON.parse(text);
          } catch {
            return;
          }
          noCrash(() => parsePolicySpec(raw), byCode('policy.'));
        }),
        fuzzParams('EC.F.6', 0.5),
      );
    },
  );

  it(ec('EC.F.6', 'parsePathsInfo: 5.000 trả lời Hub đột biến không bao giờ ném'), () => {
    const valid = [
      { type: 'file', path: 'model.onnx', size: 1234, lfs: { oid: 'a'.repeat(64), size: 1234 } },
    ];
    fc.assert(
      fc.property(jsonMutant(valid, { nonJson: true }), (raw) => {
        const r = noCrash(
          () => parsePathsInfo(raw, 'model.onnx'),
          () => false,
        );
        if (r.ok && r.value !== null)
          expect(Number.isSafeInteger(r.value.size) && r.value.size >= 0).toBe(true);
      }),
      fuzzParams('EC.F.6', 0.5),
    );
  });

  // Lỗi sản phẩm fuzz tìm ra (25/11/2026), đã sửa trong lane này: số nguyên không an toàn (2^53) từng được nhận.
  it(ec('EC.F.6', 'parsePolicySpec từ chối chunkSize 2^53 (không phải số nguyên an toàn)'), () => {
    const bad = { ...(SAMPLE as object), chunkSize: 2 ** 53, nActionSteps: 1 };
    expect(() => parsePolicySpec(bad)).toThrow();
  });
});
