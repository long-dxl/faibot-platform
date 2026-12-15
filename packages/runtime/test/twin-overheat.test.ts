// SPDX-License-Identifier: Apache-2.0
// T2.9 (WP-210, R3): quá nhiệt giữa teleop trên twin 30 Hz, đường thật runtime ↔ HAL SO-101 ↔ StsBus ↔
// VirtualStsBus, lỗi giả `setCondition(id, 'overheat')` (bit OVERHEAT 0x04 trong mọi gói trạng thái, nhiệt 80 °C).
// Ngưỡng tạm, chưa đo trên servo thật (src/safety/servo.ts): cảnh báo sau 3 lần đọc liền có bit, gỡ sau 3 lần đọc liền không bit;
// follower vào `fault` khi bit giữ 200 ms (≥ 3 lần đọc liền, tính từ lần đọc sạch cuối, trip sớm một nhịp: chốt
// 24/11/2026, `EC.faultDetectMs`); thứ tự sau trip: lệnh giữ vị trí
// (goal = vị trí đọc được) → `fault` → giữ torque `faultHoldMs` (mặc định 3000 ms) → tắt torque follower.
// T2.9h (đang ghi, dataset load được) chạy sau WP-303b.
import type { ArmRole } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import { EC } from '../../../tooling/ec/index.ts';
import { SERVO_TRIP_MIN_READS, toContractError } from '../src/index.ts';
import {
  GOAL,
  MAP,
  P,
  PRESENT_POSITION,
  SYNC_READ,
  SYNC_WRITE,
  connectTwin,
  torques,
  twin,
  type Twin,
  type TwinOptions,
} from './twin-rig.ts';

const LOSS = 0.02;
const PER_REPLY = 1 - Math.pow(1 - LOSS, 1 / 6);
const ELBOW = 3; // elbow_flex

async function teleopTwin(o: TwinOptions = {}) {
  const s = twin(o);
  await connectTwin(s);
  await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
  await s.clock.runFor(2_000);
  return s;
}

const servoEvents = (s: Twin, role: ArmRole, active?: boolean) =>
  s.events['runtime.servo'].filter(
    (e) => e.payload.role === role && (active === undefined || e.payload.active === active),
  );

const faultOf = (s: Twin) => s.events['runtime.state'].find((e) => e.payload.state === 'fault');

function lossy(seed: number): TwinOptions {
  const fault = [{ kind: 'drop' as const, probability: PER_REPLY, instruction: SYNC_READ }];
  return { seed, jitter: true, bus: { leader: { faults: fault }, follower: { faults: fault } } };
}

/** T2.9a + T2.9b trên một twin; trả các số đo. */
async function overheatScenario(s: Twin) {
  const bus = s.rig.arm('follower').bus;
  const tSet = s.clock.now();
  bus.setCondition(ELBOW, 'overheat');
  await s.clock.runFor(2_000);
  const warn = servoEvents(s, 'follower', true)[0];
  const f = faultOf(s);
  return { tSet, warn, f };
}

describe('T2.9 quá nhiệt giữa teleop (twin 30 Hz)', () => {
  it('T2.9a lỗi ở một servo follower: runtime.servo active, bus.overheat, đúng motor trong 120 ms; lúc đó vẫn teleop', async () => {
    const s = await teleopTwin();
    const tSet = s.clock.now();
    s.rig.arm('follower').bus.setCondition(ELBOW, 'overheat');
    // 120 ms: đủ 3 lần đọc để cảnh báo, chưa tới lần đọc thứ 5 (sớm nhất có thể trip).
    await s.clock.runFor(120);
    const w = servoEvents(s, 'follower', true);
    expect(w).toHaveLength(1);
    expect(w[0]!.payload).toMatchObject({
      role: 'follower',
      motor: 'elbow_flex',
      code: 'bus.overheat',
      active: true,
    });
    expect(w[0]!.t - tSet).toBeLessThanOrEqual(200);
    expect(await s.rt.getState()).toBe('teleop');
    console.info(`T2.9a: cảnh báo sau ${(w[0]!.t - tSet).toFixed(1)} ms`);
  });

  it('T2.9b lỗi giữ nguyên: fault bus.overheat trong 200 ms (không trước 3 lần đọc có bit); lệnh giữ vị trí trước fault; tắt torque sau faultHoldMs', async () => {
    const s = await teleopTwin();
    const { tSet, f } = await overheatScenario(s);
    expect(f).toBeDefined();
    expect(f!.payload.error).toMatchObject({
      code: 'bus.overheat',
      detail: { role: 'follower', motor: 'elbow_flex', holdMs: 3000 },
    });
    const dt = f!.t - tSet;
    expect(dt).toBeGreaterThanOrEqual((SERVO_TRIP_MIN_READS - 1) * P);
    expect(dt).toBeLessThanOrEqual(EC.faultDetectMs);
    // Lệnh giữ: một SYNC_WRITE Goal ghi lúc trip (byte tới bus ảo trễ < 1 ms sau khi ghi xong, nên mốc nhận
    // có thể sau mốc `fault` chút ít); sau đó không còn goal nào.
    const SETTLE = 2;
    const holdGoals = s.goals.filter((g) => g.t > f!.t - P / 2 && g.t <= f!.t + SETTLE);
    expect(holdGoals.map((g) => g.id)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(s.goals.filter((g) => g.t > f!.t + SETTLE)).toEqual([]);
    // Giữ torque tới hết faultHoldMs rồi mới tắt (tay không rơi ngay).
    const torqueAt = (ms: number) => s.clock.runFor(ms).then(() => torques(s, 'follower'));
    const elapsed = s.clock.now() - f!.t;
    expect(await torqueAt(2_900 - elapsed)).toEqual([1, 1, 1, 1, 1, 1]);
    // Tay đứng yên ở đúng goal giữ (sai số encoder ≤ 3 bước).
    const servos = s.rig.arm('follower').bus.servos;
    for (const g of holdGoals) {
      const pos = servos[g.id - 1]!.getRaw('Present_Position');
      expect(Math.abs(pos - g.goal)).toBeLessThanOrEqual(3);
    }
    expect(await torqueAt(400)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(
      s.events['runtime.error'].some(
        (e) => e.payload.code === 'runtime.watchdog' && e.payload.detail?.['holdExpired'] === true,
      ),
    ).toBe(true);
    expect(await s.rt.getState()).toBe('fault');
    console.info(`T2.9b: fault sau ${dt.toFixed(1)} ms, ${holdGoals.length} goal giữ`);
  });

  it('T2.9c bit chỉ 110 ms (3–4 lần đọc) rồi gỡ: có active rồi active:false, không fault', async () => {
    const s = await teleopTwin();
    const bus = s.rig.arm('follower').bus;
    bus.setCondition(ELBOW, 'overheat');
    await s.clock.runFor(110);
    bus.setCondition(ELBOW, 'overheat', false);
    await s.clock.runFor(3_000);
    expect(servoEvents(s, 'follower', true)).toHaveLength(1);
    const off = servoEvents(s, 'follower', false);
    expect(off).toHaveLength(1);
    expect(off[0]!.payload).toMatchObject({ motor: 'elbow_flex', code: 'bus.overheat' });
    expect(faultOf(s)).toBeUndefined();
    expect(await s.rt.getState()).toBe('teleop');
  });

  for (const seed of [1, 2, 3]) {
    it(`T2.9d seed ${seed}: 2% lần đọc mất gói, a và b vẫn đạt (b trễ thêm tối đa 2 tick mất gói)`, async () => {
      const s = await teleopTwin(lossy(seed));
      const { tSet, warn, f } = await overheatScenario(s);
      expect(warn).toBeDefined();
      expect(warn!.payload).toMatchObject({ motor: 'elbow_flex', code: 'bus.overheat' });
      expect(warn!.t - tSet).toBeLessThanOrEqual(200);
      expect(f!.payload.error?.code).toBe('bus.overheat');
      const dt = f!.t - tSet;
      console.info(
        `T2.9d seed ${seed}: cảnh báo ${(warn!.t - tSet).toFixed(1)} ms, fault ${dt.toFixed(1)} ms`,
      );
      expect(dt).toBeGreaterThanOrEqual((SERVO_TRIP_MIN_READS - 1) * P);
      expect(dt).toBeLessThanOrEqual(EC.faultDetectMs + 2 * P);
      // Không có lỗi giả nào khác gây fault hay watchdog trước đó.
      expect(s.events['runtime.error'].filter((e) => e.t < f!.t)).toEqual([]);
    });
  }

  for (const cond of ['none', 'overheat'] as const) {
    it(`T2.9e 300 tick (${cond === 'none' ? 'không lỗi' : 'đang cảnh báo quá nhiệt ở leader'}): 0 gói thêm trong vòng`, async () => {
      const s = await teleopTwin();
      if (cond === 'overheat') {
        s.rig.arm('leader').bus.setCondition(ELBOW, 'overheat');
        await s.clock.runFor(200);
        expect(servoEvents(s, 'leader', true)).toHaveLength(1);
      }
      const fb = s.rig.arm('follower').bus;
      const lb = s.rig.arm('leader').bus;
      const f0 = fb.received.length;
      const l0 = lb.received.length;
      await s.clock.runFor(300 * P);
      const f = fb.received.slice(f0);
      const l = lb.received.slice(l0);
      const n = (xs: typeof f, instr: number, addr: number) =>
        xs.filter((r) => r.instruction === instr && r.params[0] === addr).length;
      // Mỗi tick đúng: leader 1 SYNC_READ Present_Position; follower 1 SYNC_READ + 1 SYNC_WRITE Goal.
      expect(n(l, SYNC_READ, PRESENT_POSITION)).toBe(l.length);
      expect(n(f, SYNC_READ, PRESENT_POSITION) + n(f, SYNC_WRITE, GOAL)).toBe(f.length);
      expect(Math.abs(l.length - 300)).toBeLessThanOrEqual(1);
      expect(Math.abs(n(f, SYNC_READ, PRESENT_POSITION) - 300)).toBeLessThanOrEqual(1);
      expect(Math.abs(n(f, SYNC_WRITE, GOAL) - 300)).toBeLessThanOrEqual(1);
    });
  }

  it('T2.9f lỗi ở leader: chỉ cảnh báo, 10 s không fault', async () => {
    const s = await teleopTwin();
    s.rig.arm('leader').bus.setCondition(ELBOW, 'overheat');
    await s.clock.runFor(10_000);
    const w = servoEvents(s, 'leader', true);
    expect(w).toHaveLength(1);
    expect(w[0]!.payload).toMatchObject({ motor: 'elbow_flex', code: 'bus.overheat' });
    expect(faultOf(s)).toBeUndefined();
    expect(s.events['runtime.error']).toEqual([]);
    expect(await s.rt.getState()).toBe('teleop');
    expect(torques(s, 'follower')).toEqual([1, 1, 1, 1, 1, 1]);
  });

  it('T2.9.other bit khác OVERHEAT (VOLTAGE ở follower): chỉ cảnh báo bus.low_voltage, 5 s không fault', async () => {
    const s = await teleopTwin();
    s.rig.arm('follower').bus.setCondition(2, 'low_voltage');
    await s.clock.runFor(5_000);
    const w = servoEvents(s, 'follower', true);
    expect(w.map((e) => e.payload.code)).toEqual(['bus.low_voltage']);
    expect(w[0]!.payload.motor).toBe('shoulder_lift');
    expect(faultOf(s)).toBeUndefined();
    expect(await s.rt.getState()).toBe('teleop');
  });
});

describe('T2.9g kiểm nhiệt lúc vào phiên', () => {
  it('T2.9g.warn servo follower 65 °C: cảnh báo kèm temperatureC, vẫn vào teleop', async () => {
    const s = twin();
    await connectTwin(s);
    s.rig.arm('follower').bus.servos[1]!.setSensors({ temperature: 65 });
    await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    expect(await s.rt.getState()).toBe('teleop');
    const w = servoEvents(s, 'follower', true);
    expect(w).toHaveLength(1);
    expect(w[0]!.payload).toMatchObject({
      motor: 'shoulder_lift',
      code: 'bus.overheat',
      active: true,
      temperatureC: 65,
    });
    await s.clock.runFor(1_000);
    expect(faultOf(s)).toBeUndefined();
    await s.clock.drive(s.rt.stop());
  });

  for (const [name, set] of [
    ['bit', (s: Twin) => s.rig.arm('follower').bus.setCondition(ELBOW, 'overheat')],
    ['limit', (s: Twin) => s.rig.arm('follower').bus.servos[2]!.setSensors({ temperature: 70 })],
  ] as const) {
    it(`T2.9g.reject_${name} servo follower ${name === 'bit' ? 'đang báo quá nhiệt' : 'ở 70 °C'}: startTeleop từ chối bằng bus.overheat, Torque_Enable = 0 mọi servo follower`, async () => {
      const s = twin();
      await connectTwin(s);
      set(s);
      const fb = s.rig.arm('follower').bus;
      const before = fb.received.length;
      let err: unknown = null;
      try {
        await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
      } catch (e) {
        err = e;
      }
      expect(toContractError(err)).toMatchObject({
        code: 'bus.overheat',
        detail: { role: 'follower', motor: 'elbow_flex' },
      });
      expect(await s.rt.getState()).toBe('idle');
      expect(torques(s, 'follower')).toEqual([0, 0, 0, 0, 0, 0]);
      // Không có lệnh ghi nào (configure, torque) tới follower sau khi kiểm nhiệt.
      expect(fb.received.slice(before).filter((r) => r.instruction !== SYNC_READ)).toEqual([]);
    });
  }

  it('T2.9g.leader servo leader đang báo quá nhiệt: cũng từ chối (role leader), không bật torque follower', async () => {
    const s = twin();
    await connectTwin(s);
    s.rig.arm('leader').bus.setCondition(1, 'overheat');
    let err: unknown = null;
    try {
      await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    } catch (e) {
      err = e;
    }
    expect(toContractError(err)).toMatchObject({
      code: 'bus.overheat',
      detail: { role: 'leader', motor: 'shoulder_pan' },
    });
    expect(torques(s, 'follower')).toEqual([0, 0, 0, 0, 0, 0]);
  });
});

describe('WP-210 hết hạn giữ: đọc lại torque, không tin lệnh ghi', () => {
  it('T2.9b.stuck servo trả gói có bit lỗi nhưng không chạy lệnh tắt torque: báo unplug_power, ArmInfo.torque còn true', async () => {
    let stuck = false;
    const s = await teleopTwin({
      onRequest: (role, r) => {
        // WRITE Torque_Enable = 0 tới elbow_flex: servo trả lời (kèm bit OVERHEAT) nhưng không chạy lệnh.
        if (!stuck || role !== 'follower' || r.instruction !== 0x03) return;
        if (r.id !== ELBOW || r.params[0] !== 40 || r.params[1] !== 0) return;
        const servo = s.rig.arm('follower').bus.servos[ELBOW - 1]!;
        queueMicrotask(() => servo.setRaw('Torque_Enable', 1));
      },
    });
    stuck = true;
    s.rig.arm('follower').bus.setCondition(ELBOW, 'overheat');
    await s.clock.runFor(1_500 + 3_500);
    expect(faultOf(s)!.payload.error?.code).toBe('bus.overheat');
    expect(torques(s, 'follower')).toEqual([0, 0, 1, 0, 0, 0]);
    const last = s.events['runtime.error'].at(-1)!.payload;
    expect(last.detail).toMatchObject({
      holdExpired: true,
      torqueOn: true,
      action: 'unplug_power',
      role: 'follower',
    });
    expect(
      s.events['runtime.error'].some((e) => e.payload.message.includes('đã tắt torque follower')),
    ).toBe(false);
    expect((await s.clock.drive(s.rt.getArm('follower')))!.torque).toBe(true);
  });
});

describe('WP-210 kiểm nhiệt lúc vào phiên: đọc hết các tay rồi mới từ chối', () => {
  it('T2.9g.both leader quá nhiệt và follower 65 °C: vẫn có cảnh báo của follower, rồi từ chối theo leader', async () => {
    const s = twin();
    await connectTwin(s);
    s.rig.arm('leader').bus.setCondition(1, 'overheat');
    s.rig.arm('follower').bus.servos[4]!.setSensors({ temperature: 65 });
    let err: unknown = null;
    try {
      await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    } catch (e) {
      err = e;
    }
    expect(toContractError(err)).toMatchObject({
      code: 'bus.overheat',
      detail: { role: 'leader' },
    });
    expect(servoEvents(s, 'follower', true).map((e) => e.payload)).toMatchObject([
      { motor: 'wrist_roll', temperatureC: 65 },
    ]);
    expect(torques(s, 'follower')).toEqual([0, 0, 0, 0, 0, 0]);
  });
});
