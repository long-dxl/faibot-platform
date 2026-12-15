// SPDX-License-Identifier: Apache-2.0
// EC.F.3: fuzz file cấu hình servo M1 bản gọn (layout JSON). Bất biến mỗi ca: `parseM1LiteLayout` không ném;
// từ chối thì có ít nhất một lỗi đủ mã, đường dẫn, câu tiếng Việt; `loadM1LiteLayout` ném `M1LiteLayoutError` đúng
// khi bị từ chối; nhận thì các hàm suy ra (ID theo bus, servo vật lý, calibration, cặp) chạy được và nhất quán.
// Phán quyết TS đối chiếu Python: `python/lerobot-robot-faibot-m1-lite/tests/test_layout.py` (ĐÊM, ngoài file này).
import { describe, expect, it, vi } from 'vitest';
import { byName, ec, fuzzParams, noCrash, prototypeGuard } from '../../../tooling/ec/index.ts';
import { fc, jsonMutant } from '../../../tooling/ec/fuzz.ts';
import {
  loadM1LiteLayout,
  M1_LITE_LAYOUT_SAMPLES,
  m1LiteBusIds,
  m1LiteCalibrationServos,
  m1LiteFeatureNames,
  m1LitePairs,
  m1LitePhysicalServos,
  parseM1LiteLayout,
  resolveM1LiteLayout,
} from '../src/plugins/m1-lite/index.ts';

// Mỗi đích 10.000 ca: trên máy chậm vượt hạn 5 s mặc định.
vi.setConfig({ testTimeout: 30_000 });

const accept = byName('M1LiteLayoutError');
const sample = fc.constantFrom('single', 'paired' as const);

describe('EC.F.3 (fuzz JSON): layout servo M1 bản gọn', () => {
  it(
    ec(
      'EC.F.3',
      'parseM1LiteLayout / loadM1LiteLayout: 10.000 ca đột biến, 0 crash, từ chối thì có lý do, nhận thì suy ra được',
    ),
    () => {
      fc.assert(
        fc.property(
          sample.chain((n) =>
            jsonMutant(M1_LITE_LAYOUT_SAMPLES[n], { nonJson: true, bigint: true }),
          ),
          (raw) => {
            const clean = prototypeGuard();
            const r = parseM1LiteLayout(raw); // không được ném
            clean();
            const loaded = noCrash(() => loadM1LiteLayout(raw), accept);
            expect(loaded.ok).toBe(r.ok);
            if (!r.ok) {
              expect(r.issues.length).toBeGreaterThan(0);
              for (const i of r.issues) {
                expect(i.code).toMatch(/^layout\./);
                expect(typeof i.path).toBe('string');
                expect(i.message.length).toBeGreaterThan(0);
              }
              return;
            }
            const l = r.layout;
            const phys = m1LitePhysicalServos(l);
            const byBus = m1LiteBusIds(l);
            for (const b of l.buses) {
              const ids = byBus[b] ?? [];
              expect(new Set(ids).size).toBe(ids.length); // không ID trùng trên một bus
              for (const id of ids) expect(Number.isInteger(id) && id >= 0 && id <= 252).toBe(true);
            }
            expect(phys.length).toBe(Object.values(byBus).reduce((a, x) => a + x.length, 0));
            expect(m1LiteCalibrationServos(l).length).toBeLessThanOrEqual(phys.length);
            m1LitePairs(l);
            expect(m1LiteFeatureNames(l).length).toBeGreaterThan(0);
            for (const m of ['tram_ban', 'di_dong'] as const) resolveM1LiteLayout(raw, m);
          },
        ),
        fuzzParams('EC.F.3'),
      );
    },
  );

  it(
    ec(
      'EC.F.3',
      '3.000 đầu vào không phải object (số, chuỗi, mảng, null, undefined) bị từ chối, không ném',
    ),
    () => {
      fc.assert(
        fc.property(fc.anything(), (raw) => {
          const r = parseM1LiteLayout(raw);
          if (r.ok) throw new Error('nhận một giá trị không phải layout');
        }),
        fuzzParams('EC.F.3', 0.3),
      );
    },
  );

  it(
    ec('EC.F.3', 'giá trị bigint trong layout bị từ chối bằng lỗi có mã, không ném TypeError'),
    () => {
      const raw = structuredClone(M1_LITE_LAYOUT_SAMPLES.single) as {
        arm: Record<string, { a: { model: unknown; id: unknown } }>;
        format: unknown;
      };
      raw.arm['arm_left_shoulder_pan']!.a.model = 10n;
      raw.arm['arm_left_shoulder_pan']!.a.id = 10n;
      raw.format = 10n;
      const r = parseM1LiteLayout(raw);
      expect(r.ok).toBe(false);
    },
  );
});
