// SPDX-License-Identifier: Apache-2.0
// WP-210 (T2.9, phần đơn vị): ngưỡng của bộ theo dõi byte lỗi servo và kiểm nhiệt lúc vào phiên, chạy thẳng
// trên `ServoMonitor`/`checkEntryTemperatures` với chuỗi số đọc dựng tay (đồng hồ ms tự đặt).
import { describe, expect, it } from 'vitest';
import { EC } from '../../../tooling/ec/index.ts';
import { connectArm, harness } from './fakes.ts';
import {
  Runtime,
  VirtualClock,
  toContractError,
  ENTRY_LIMIT_C,
  ENTRY_WARN_C,
  SERVO_TRIP_MIN_READS,
  SERVO_TRIP_MS,
  SERVO_CLEAR_READS,
  SERVO_WARN_READS,
  ServoMonitor,
  checkEntryTemperatures,
} from '../src/index.ts';

const P = 1000 / 30;
const HOT = 4;
const OK = 0;
const st = (elbow: number) => ({ shoulder_pan: 0, elbow_flex: elbow });

/** Cho `n` lần đọc liền (mỗi chu kỳ một lần) bắt đầu từ `t`; trả lần trip đầu tiên (ms) nếu có. */
function feed(m: ServoMonitor, from: number, n: number, byte: number, every = 1) {
  let trip: number | null = null;
  const warnings = [];
  for (let i = 0; i < n; i++) {
    if (i % every !== 0) continue; // tick mất gói: không gọi observe
    const now = from + i * P;
    const r = m.observe(st(byte), now, now);
    warnings.push(...r.warnings);
    if (r.trip && trip === null) trip = now;
  }
  return { trip, warnings };
}

describe('WP-210 ngưỡng ServoMonitor', () => {
  it('T2.9.unit.thresholds: hằng số đúng PLAN 3.7 điểm 2 và quyết định 24/11 (fault khi bit giữ 200 ms)', () => {
    expect([SERVO_WARN_READS, SERVO_CLEAR_READS]).toEqual([3, 3]);
    expect([SERVO_TRIP_MS, SERVO_TRIP_MIN_READS]).toEqual([EC.faultDetectMs, 3]);
    expect([ENTRY_WARN_C, ENTRY_LIMIT_C]).toEqual([60, 70]);
  });

  it('T2.9.unit.warn: 2 lần đọc có bit chưa cảnh báo, lần thứ 3 thì có; 3 lần không bit thì gỡ', () => {
    const m = new ServoMonitor('follower', true);
    expect(feed(m, 0, 2, HOT).warnings).toEqual([]);
    const on = feed(m, 2 * P, 1, HOT).warnings;
    expect(on).toEqual([
      { role: 'follower', t: 2 * P, motor: 'elbow_flex', code: 'bus.overheat', active: true },
    ]);
    expect(feed(m, 3 * P, 2, OK).warnings).toEqual([]);
    expect(feed(m, 5 * P, 1, OK).warnings).toMatchObject([{ active: false, motor: 'elbow_flex' }]);
    expect(m.activeWarnings()).toEqual([]);
  });

  for (const [byte, code] of [
    [HOT, 'bus.overheat'],
    [32, 'bus.stall'],
  ] as const) {
    it(`T2.9.unit.trip_time ${code}: thời gian giữ tính từ lần đọc sạch cuối; không horizon thì trip đúng mốc 200 ms`, () => {
      const m = new ServoMonitor('follower', true);
      feed(m, 0, 1, OK);
      const r: number[] = [];
      for (let i = 1; i < 20; i++) {
        const o = m.observe(st(byte), i * P, i * P);
        if (o.trip) {
          expect(o.trip).toMatchObject({ motor: 'elbow_flex', code });
          r.push(i * P);
          break;
        }
      }
      expect(r[0]!).toBeGreaterThanOrEqual(SERVO_TRIP_MS - 1e-6);
      expect(r[0]!).toBeLessThanOrEqual(SERVO_TRIP_MS + P + 1e-6);
    });
  }

  it('T2.9.unit.horizon: có horizon (chu kỳ + 2 × hạn nóng) thì trip sớm một nhịp, trước mốc 200 ms', () => {
    const m = new ServoMonitor('follower', true);
    feed(m, 0, 1, OK);
    const horizon = P + 24;
    let trip: number | null = null;
    for (let i = 1; i < 20 && trip === null; i++) {
      if (m.observe(st(HOT), i * P, i * P, horizon).trip) trip = i * P;
    }
    expect(trip).not.toBeNull();
    expect(trip! + horizon).toBeGreaterThanOrEqual(SERVO_TRIP_MS);
    expect(trip!).toBeLessThan(SERVO_TRIP_MS);
  });

  it('T2.9.unit.noise: một hay hai gói đơn lẻ có bit (giữa các lần đọc sạch) không bao giờ trip', () => {
    const m = new ServoMonitor('follower', true);
    let now = 0;
    for (let k = 0; k < 50; k++) {
      for (const b of [HOT, HOT, OK, OK, OK, OK, OK, OK, OK, 32, OK]) {
        // khoảng đọc rất thưa (tick mất gói): mốc giữ lớn nhưng chưa đủ số lần đọc liền
        now += 5 * P;
        expect(m.observe(st(b), now, now, P + 24).trip).toBeNull();
      }
    }
  });

  it('T2.9.unit.lost_ticks: tick mất gói không cộng, không xoá; vẫn trip khi đủ 3 lần đọc và 200 ms', () => {
    const m = new ServoMonitor('follower', true);
    feed(m, 0, 1, OK);
    // Mỗi 2 tick mất 1.
    const { trip } = feed(m, P, 40, HOT, 2);
    expect(trip).not.toBeNull();
    expect(trip!).toBeGreaterThanOrEqual(SERVO_TRIP_MS);
    expect(trip!).toBeLessThanOrEqual(SERVO_TRIP_MS + 2 * P + 1);
  });

  it('T2.9.unit.reset: một lần đọc sạch xoá chuỗi; trip tính lại từ lần đọc sạch đó', () => {
    const m = new ServoMonitor('follower', true);
    feed(m, 0, 1, OK);
    expect(feed(m, P, 5, HOT).trip).toBeNull(); // 33 … 167 ms
    feed(m, 6 * P, 1, OK);
    const { trip } = feed(m, 7 * P, 40, HOT);
    expect(trip! - 6 * P).toBeGreaterThanOrEqual(SERVO_TRIP_MS - 1e-6);
  });

  it('T2.9.unit.leader: leader không bao giờ trip, chỉ cảnh báo', () => {
    const m = new ServoMonitor('leader', false);
    const r = feed(m, 0, 600, HOT);
    expect(r.trip).toBeNull();
    expect(r.warnings).toMatchObject([{ role: 'leader', active: true, code: 'bus.overheat' }]);
  });

  it('T2.9.unit.stall_warn_only: motor khai miễn (kẹp) có OVERLOAD 5 s chỉ cảnh báo; OVERHEAT ở nó vẫn trip; motor khác vẫn trip', () => {
    const m = new ServoMonitor('follower', true, new Set(['elbow_flex']));
    const r = feed(m, 0, 150, 32);
    expect(r.trip).toBeNull();
    expect(r.warnings.map((w) => w.code)).toEqual(['bus.stall']);
    expect(
      feed(new ServoMonitor('follower', true, new Set(['elbow_flex'])), 0, 30, HOT).trip,
    ).not.toBeNull();
    expect(
      feed(new ServoMonitor('follower', true, new Set(['gripper'])), 0, 30, 32).trip,
    ).not.toBeNull();
  });

  it('T2.9.unit.other_bits: VOLTAGE, ANGLE|OVERELE chỉ cảnh báo đúng mã, không trip', () => {
    for (const [byte, code] of [
      [1, 'bus.low_voltage'],
      [2, 'bus.servo_status'],
      [8, 'bus.servo_status'],
    ] as const) {
      const m = new ServoMonitor('follower', true);
      const r = feed(m, 0, 90, byte);
      expect(r.trip).toBeNull();
      expect(r.warnings.map((w) => w.code)).toEqual([code]);
    }
  });
});

describe('WP-210 kiểm nhiệt lúc vào phiên', () => {
  it('T2.9.unit.entry: < 60 không gì; 60–69 cảnh báo; ≥ 70 hoặc bit OVERHEAT thì từ chối', () => {
    expect(checkEntryTemperatures('follower', { a: 59 }, { a: 0 }, 0)).toEqual({
      warnings: [],
      reject: null,
    });
    const w = checkEntryTemperatures('follower', { a: 60, b: 69 }, {}, 5);
    expect(w.reject).toBeNull();
    expect(w.warnings.map((x) => [x.motor, x.temperatureC, x.active])).toEqual([
      ['a', 60, true],
      ['b', 69, true],
    ]);
    expect(checkEntryTemperatures('follower', { a: 70 }, {}, 0).reject).toEqual({
      motor: 'a',
      temperatureC: 70,
      bit: false,
    });
    expect(checkEntryTemperatures('leader', { a: 40 }, { a: HOT }, 0).reject).toEqual({
      motor: 'a',
      temperatureC: 40,
      bit: true,
    });
  });
});

describe('WP-210 kiểm nhiệt lúc vào phiên qua startRollout', () => {
  async function rolloutRig(o: {
    temperatures?: Record<string, number>;
    statusBits?: Record<string, number>;
  }) {
    const clock = new VirtualClock();
    const h = harness(clock);
    const rt = new Runtime(h.deps);
    await connectArm(clock, rt, h, 'follower');
    if (o.temperatures) Object.assign(h.follower.temperatures, o.temperatures);
    if (o.statusBits) h.follower.statusBits = o.statusBits;
    return { clock, h, rt };
  }

  it('T2.9g.rollout_warn follower 65 °C: cảnh báo kèm temperatureC, vẫn vào rollout', async () => {
    const { clock, h, rt } = await rolloutRig({ temperatures: { wrist_flex: 65 } });
    await clock.drive(rt.startSourceRollout({ fps: 30, source: () => null }));
    expect(await rt.getState()).toBe('rollout');
    expect(h.follower.temperatureReads).toBe(1);
    expect(h.events['runtime.servo'].map((e) => e.payload)).toMatchObject([
      {
        role: 'follower',
        motor: 'wrist_flex',
        code: 'bus.overheat',
        active: true,
        temperatureC: 65,
      },
    ]);
    await clock.drive(rt.stop());
  });

  it('T2.9g.rollout_reject follower báo OVERHEAT: startRollout từ chối bus.overheat, không configure', async () => {
    const { clock, h, rt } = await rolloutRig({ statusBits: { gripper: 4 } });
    const before = h.follower.configures;
    let err: unknown = null;
    try {
      await clock.drive(rt.startSourceRollout({ fps: 30, source: () => null }));
    } catch (e) {
      err = e;
    }
    expect(toContractError(err)).toMatchObject({
      code: 'bus.overheat',
      detail: { role: 'follower', motor: 'gripper' },
    });
    expect(await rt.getState()).toBe('idle');
    expect(h.follower.configures).toBe(before);
  });
});
