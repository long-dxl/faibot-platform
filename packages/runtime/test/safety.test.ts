// SPDX-License-Identifier: Apache-2.0
// Lớp an toàn: kẹp biên (thô, sau quy đổi), giới hạn bước mỗi tick, watchdog, dừng khẩn.
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SAFETY,
  VirtualClock,
  SafetyFilter,
  Watchdog,
  boundsFromCalibration,
  emergencyStop,
  validateSafetyConfig,
} from '../src/index.ts';
import { JOINTS, MOTORS, rng, sampleCalibration, testNormalizer } from './fakes.ts';

const cal = sampleCalibration();
const norm = testNormalizer(cal, JOINTS);
const bounds = boundsFromCalibration(cal, MOTORS, norm);

describe('safety.bounds', () => {
  it('mọi giá trị trong biên quy đổi ra thô nằm trong [range_min, range_max], kể cả drive_mode = 1', () => {
    const r = rng(42);
    for (const m of MOTORS) {
      const b = bounds[`${m}.pos`]!;
      const c = cal[m]!;
      for (const v of [b.min, b.max]) {
        const raw = norm.toRaw(m, v);
        expect(raw).toBeGreaterThanOrEqual(c.range_min);
        expect(raw).toBeLessThanOrEqual(c.range_max);
      }
      for (let i = 0; i < 20_000; i++) {
        const v = b.min + (b.max - b.min) * r();
        const raw = norm.toRaw(m, v);
        expect(raw >= c.range_min && raw <= c.range_max).toBe(true);
      }
      // biên chỉ hụt tối đa một bước thô ở đầu thấp
      expect(norm.toRaw(m, b.min) - c.range_min).toBeLessThanOrEqual(1);
    }
  });

  it('thiếu calibration thì ném', () => {
    expect(() => boundsFromCalibration({}, ['gripper'], norm)).toThrow(RangeError);
  });
});

describe('safety.filter', () => {
  it('kẹp biên', () => {
    const f = new SafetyFilter({ ...DEFAULT_SAFETY, maxRelativeTarget: null }, bounds);
    const b = bounds['shoulder_pan.pos']!;
    const r = f.filter({ 'shoulder_pan.pos': b.max + 50, 'gripper.pos': -10 }, null);
    expect(r.action['shoulder_pan.pos']).toBe(b.max);
    expect(r.action['gripper.pos']).toBe(bounds['gripper.pos']!.min);
    expect(r.clamped).toEqual(['shoulder_pan.pos', 'gripper.pos']);
  });

  it('bỏ giá trị không hữu hạn và khớp không có biên', () => {
    const f = new SafetyFilter(DEFAULT_SAFETY, bounds);
    const r = f.filter({ 'shoulder_pan.pos': Number.NaN, 'la.pos': 1 }, null);
    expect(r.action).toEqual({});
    expect(r.dropped).toEqual(['shoulder_pan.pos', 'la.pos']);
  });

  it('giới hạn bước so với goal trước và vị trí hiện tại (như max_relative_target)', () => {
    const f = new SafetyFilter({ ...DEFAULT_SAFETY, maxRelativeTarget: 5 }, bounds);
    f.reset({ 'shoulder_pan.pos': 0 });
    let r = f.filter({ 'shoulder_pan.pos': 30 }, { 'shoulder_pan.pos': 0 });
    expect(r.action['shoulder_pan.pos']).toBe(5);
    expect(r.limited).toEqual(['shoulder_pan.pos']);
    f.commit(r.action);
    // gói đọc mất (present null): vẫn giới hạn theo goal trước
    r = f.filter({ 'shoulder_pan.pos': 30 }, null);
    expect(r.action['shoulder_pan.pos']).toBe(10);
    f.commit(r.action);
    // servo bị chặn ở 0: goal_trước ± 5 = [5, 15] giao 0 ± 15 → 15; rồi đứng ở 0 + 3·5, không chạy xa hơn
    r = f.filter({ 'shoulder_pan.pos': 30 }, { 'shoulder_pan.pos': 0 });
    expect(r.action['shoulder_pan.pos']).toBe(15);
    f.commit(r.action);
    r = f.filter({ 'shoulder_pan.pos': 30 }, { 'shoulder_pan.pos': 0 });
    expect(r.action['shoulder_pan.pos']).toBe(15);
    f.commit(r.action);
    // servo bị đẩy lùi về −10: goal_trước ± 5 = [10, 20] và −10 ± 15 = [−25, 5] rời nhau → 10 (gần servo nhất)
    r = f.filter({ 'shoulder_pan.pos': 30 }, { 'shoulder_pan.pos': -10 });
    expect(r.action['shoulder_pan.pos']).toBe(10);
  });

  it('follower có trễ bậc 1 vẫn bám được leader chạy gần trần bước (cửa sổ quanh p rộng 3·m)', () => {
    // Servo vị trí bậc 1 (τ = 60 ms như servo ảo), vòng 30 Hz, leader chạy đều 4 đơn vị/tick (120 °/s, dưới
    // trần 5/tick). Cửa sổ p ± m (k = 1) ghìm follower ở ≈ 2,1 đơn vị/tick: lệch tăng mãi.
    const T = 1000 / 30;
    const tau = 60;
    const f = new SafetyFilter({ ...DEFAULT_SAFETY, clampToRange: false, maxRelativeTarget: 5 });
    let p = 0;
    let lead = 0;
    f.reset({ 'wrist_roll.pos': p });
    let worst = 0;
    for (let i = 0; i < 90; i++) {
      lead += 4;
      const r = f.filter({ 'wrist_roll.pos': lead }, { 'wrist_roll.pos': p });
      const g = r.action['wrist_roll.pos']!;
      f.commit(r.action);
      p += (g - p) * (1 - Math.exp(-T / tau));
      if (i >= 30) worst = Math.max(worst, lead - p);
    }
    // lệch ổn định ≈ v·τ + một tick ≈ 4·(1 + 60/33,3) ≈ 11
    expect(worst).toBeLessThan(15);
  });

  it('giới hạn theo từng khớp; khớp không khai thì không giới hạn', () => {
    const f = new SafetyFilter(
      { ...DEFAULT_SAFETY, clampToRange: false, maxRelativeTarget: { gripper: 2 } },
      null,
    );
    f.reset({ 'gripper.pos': 10, 'shoulder_pan.pos': 0 });
    const r = f.filter({ 'gripper.pos': 50, 'shoulder_pan.pos': 90 }, null);
    expect(r.action).toEqual({ 'gripper.pos': 12, 'shoulder_pan.pos': 90 });
  });

  it('không biết vị trí để giới hạn bước thì không gửi khớp đó', () => {
    const f = new SafetyFilter({ ...DEFAULT_SAFETY, maxRelativeTarget: 5 }, bounds);
    const r = f.filter({ 'shoulder_pan.pos': 1 }, null);
    expect(r.dropped).toEqual(['shoulder_pan.pos']);
  });

  it('kiểm cấu hình', () => {
    expect(validateSafetyConfig(DEFAULT_SAFETY)).toBeNull();
    expect(validateSafetyConfig({ ...DEFAULT_SAFETY, watchdogMs: 0 })).not.toBeNull();
    expect(
      validateSafetyConfig({ ...DEFAULT_SAFETY, maxRelativeTarget: { a: Number.NaN } }),
    ).not.toBeNull();
  });
});

describe('safety.watchdog', () => {
  it('trip trước mốc timeout một chu kỳ khi hỏi kèm horizon', () => {
    const w = new Watchdog(200, 0);
    expect(w.expired(166, 33.3)).toBe(false);
    expect(w.expired(167, 33.3)).toBe(true);
    expect(w.expired(199)).toBe(false);
    expect(w.expired(200)).toBe(true);
    w.feed(150);
    expect(w.expired(300)).toBe(false);
  });
});

describe('safety.estop', () => {
  it('gọi đường khẩn mọi tay đồng bộ, không qua mutex; tay lỗi, treo không chặn tay khác', async () => {
    const clock = new VirtualClock();
    const called: string[] = [];
    const dev = (name: string, r: () => Promise<unknown>) =>
      ({
        emergencyTorqueOff: () => {
          called.push(name);
          return r();
        },
      }) as never;
    const p = emergencyStop(
      [
        {
          name: 'a',
          device: dev('a', () => Promise.resolve({ sent: true, confirmed: true, unconfirmed: [] })),
        },
        { name: 'b', device: dev('b', () => Promise.reject(new Error('x'))) },
        { name: 'c', device: dev('c', () => new Promise(() => undefined)) },
      ],
      { clock, timeoutMs: 400 },
    );
    // cả ba được gọi ngay trong lượt gọi, trước await đầu tiên
    expect(called).toEqual(['a', 'b', 'c']);
    const t0 = clock.now();
    const r = await clock.drive(p);
    expect(clock.now() - t0).toBeLessThanOrEqual(400);
    expect(r.confirmed).toBe(false);
    expect(r.arms.map((a) => [a.name, a.confirmed, a.timedOut])).toEqual([
      ['a', true, false],
      ['b', false, false],
      ['c', false, true],
    ]);
  });
});
