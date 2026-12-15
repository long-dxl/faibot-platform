// SPDX-License-Identifier: Apache-2.0
// Chiều TS → Python của bộ đối chiếu (T0.10, T1.4, T1.5): tính ca thử bằng mã TS rồi ghi JSON
// theo tools/compat/fixtures/FORMAT.md. Khi có biến COMPAT_CASES_DIR (do tools/compat/run.sh đặt)
// thì ghi file vào thư mục đó để pytest so với hàm gốc của LeRobot.
/// <reference types="node" />
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LEROBOT_COMPAT_VERSION, type LeRobotCalibration } from '@faibotic/contracts';
import { v0_6_1 } from '../src/index.ts';
import { CALIBRATION, MOTORS, lcg, rawGrid, userValues, type NormalizeCase } from './cases.ts';

function emit(name: string, doc: unknown): void {
  const dir = process.env['COMPAT_CASES_DIR'];
  if (dir !== undefined && dir !== '') {
    writeFileSync(join(dir, name), `${JSON.stringify(doc, null, 1)}\n`);
  }
}

/** T1.5 cần ≥ 10.000 giá trị: mọi giá trị thô 0..4095 và 2.500 giá trị người dùng mỗi motor. */
const UNNORMALIZE_PER_MOTOR = 2500;

describe('compat: sinh ca thử TS cho pytest', () => {
  it('ghi normalize-ts.json (T0.10, T1.5)', () => {
    const n = v0_6_1.createNormalizer({ calibration: CALIBRATION, motors: MOTORS });
    const cases: NormalizeCase[] = [];
    let seed = 11;
    for (const [motor, spec] of Object.entries(MOTORS)) {
      // 100 ca đầu của mỗi motor giữ như T0.10 (lưới đều), sau đó đủ mọi giá trị thô.
      const raws = [...rawGrid(), ...Array.from({ length: 4096 }, (_, k) => k)];
      for (const raw of raws)
        cases.push({ op: 'normalize', motor, input: raw, output: n.toUser(motor, raw) });
      const users = [
        ...userValues(spec.norm, (seed += 1), UNNORMALIZE_PER_MOTOR - 41),
        // Số nguyên và nửa nguyên quanh 0 và quanh biên, nơi int() dễ lệch nhất.
        ...Array.from(
          { length: 41 },
          (_, k) => (k - 20) * 0.5 + (spec.norm === 'range_0_100' ? 100 : 0),
        ),
      ];
      for (const v of users) {
        cases.push({ op: 'unnormalize', motor, input: v, output: n.toRaw(motor, v) });
      }
    }
    expect(
      cases.filter((c) => c.motor === 'shoulder_pan' && c.op === 'normalize').slice(0, 100),
    ).toHaveLength(100);
    expect(cases.length).toBeGreaterThanOrEqual(10_000);
    emit('normalize-ts.json', {
      format: 'faibotic-compat/normalize@1',
      lerobot_version: LEROBOT_COMPAT_VERSION,
      producer: 'faibotic-ts',
      bus: 'feetech',
      motors: MOTORS,
      calibration: CALIBRATION,
      cases,
    });
  });

  it('ghi calibration-ts.json (T1.4)', () => {
    const names = [
      'shoulder_pan',
      'shoulder_lift',
      'elbow_flex',
      'wrist_flex',
      'wrist_roll',
      'gripper',
    ];
    const motors = Object.fromEntries(names.map((nm, i) => [nm, { id: i + 1, model: 'sts3215' }]));
    const ids = Object.fromEntries(names.map((nm, i) => [nm, i + 1]));
    const rnd = lcg(2026);
    const int = (lo: number, hi: number): number => lo + Math.floor(rnd() * (hi - lo + 1));
    const cases = Array.from({ length: 50 }, (_, k) => {
      // Thứ tự motor xoay vòng để kiểm thứ tự được giữ khi đọc/ghi.
      const order = names.map((_, i) => names[(i + k) % names.length] ?? '');
      const calibration: Record<string, LeRobotCalibration[string]> = {};
      for (const nm of order) {
        const lo = int(0, 4094);
        calibration[nm] = {
          id: ids[nm] ?? 0,
          drive_mode: int(0, 1),
          homing_offset: int(-2047, 2047),
          range_min: lo,
          range_max: int(lo + 1, 4095),
        };
      }
      const text = v0_6_1.formatCalibrationJson(calibration);
      return {
        text,
        calibration,
        writes: v0_6_1.writeCalibrationPlan(v0_6_1.parseCalibrationJson(text), ids),
      };
    });
    expect(cases).toHaveLength(50);
    emit('calibration-ts.json', {
      format: 'faibotic-compat/calibration@1',
      lerobot_version: LEROBOT_COMPAT_VERSION,
      producer: 'faibotic-ts',
      bus: 'feetech',
      motors,
      cases,
    });
  });
});
