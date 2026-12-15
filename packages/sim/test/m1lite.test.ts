// SPDX-License-Identifier: Apache-2.0
// ML.6 (lane m1lite-sim): Faibot M1 bản gọn ảo trên bus ảo, ở mức byte (không qua HAL):
// - dựng từ file cấu hình servo (single, paired): đủ servo trên đúng bus, Model_Number theo model;
// - bánh chế độ vận tốc, tư thế đế tích phân đúng với lệnh hằng (thẳng, cung tròn, quay tại chỗ, có dốc gia tốc);
// - lift chế độ vận tốc, encoder quấn vòng, công tắc dưới, chặn cứng;
// - lỗi giả bánh kẹt, lift kẹt, lỡ gói đọc lift, mất nguồn servo / bus bật tắt được.
// Mã lỗi ở plugin cho từng lỗi giả: test HAL `m1lite-sim.test.ts`.
import { describe, expect, it } from 'vitest';
import {
  BROADCAST_ID,
  buildPacket,
  decodeSignMagnitude,
  encodeSignMagnitude,
  INST,
  integratePose,
  ManualClock,
  m1LiteSimServos,
  M1_LITE_SIM_BASE,
  M1_LITE_SIM_LAYOUT_SAMPLES,
  M1_LITE_SIM_MODEL_NUMBERS,
  OmniBase,
  parseM1LiteSimLayout,
  VirtualM1Lite,
  type VirtualStsBus,
} from '../src/index.ts';
import { syncRead, syncWrite, transact, u16 } from './m1-helpers.ts';

const A = {
  model: 3,
  mode: 33,
  torque: 40,
  accel: 41,
  goal: 42,
  goalVel: 46,
  lock: 55,
  present: 56,
  vel: 58,
  load: 60,
} as const;
const OVERLOAD = 32;

function write(bus: VirtualStsBus, id: number, address: number, bytes: number[]) {
  return transact(bus, buildPacket(id, INST.WRITE, [address, ...bytes]), 1);
}

async function read16(bus: VirtualStsBus, id: number, address: number) {
  const r = await transact(bus, buildPacket(id, INST.READ, [address, 2]), 1);
  const g = r.get(id);
  return g ? { error: g.error, value: u16(g.data) } : null;
}

/** Bật chế độ vận tốc cho servo `id` (Lock 0, Operating_Mode 1, Acceleration, torque 1). */
async function velocityMode(bus: VirtualStsBus, id: number, accel = 0) {
  await write(bus, id, A.lock, [0]);
  await write(bus, id, A.mode, [1]);
  await write(bus, id, A.accel, [accel]);
  await write(bus, id, A.torque, [1]);
}

function setVelocities(bus: VirtualStsBus, v: Readonly<Record<number, number>>) {
  syncWrite(
    bus,
    A.goalVel,
    2,
    Object.fromEntries(Object.entries(v).map(([k, x]) => [k, encodeSignMagnitude(x, 15)])),
  );
}

function make(o: ConstructorParameters<typeof VirtualM1Lite>[0] = {}) {
  const clock = new ManualClock();
  const lite = new VirtualM1Lite({ clock, bus: { timing: 'instant' }, ...o });
  const left = lite.bus('left');
  const wheelIds = M1_LITE_SIM_BASE.wheels.map((w) => lite.layout.wheels[w.servo]!.id);
  return { clock, lite, left, right: lite.bus('right'), wheelIds };
}

describe('m1lite.sim.layout: robot ảo theo file cấu hình', () => {
  for (const name of ['single', 'paired'] as const) {
    it(`m1lite.sim.layout.${name}: đủ servo trên đúng bus, PING trả lời, Model_Number theo model`, async () => {
      const { lite } = make({ layout: name });
      const specs = m1LiteSimServos(lite.layout);
      expect(specs.length).toBe(name === 'single' ? 16 : 20);
      expect(specs.filter((s) => s.role === 'wheel').map((s) => s.name)).toEqual([
        'base_left_wheel',
        'base_back_wheel',
        'base_right_wheel',
      ]);
      for (const s of specs) {
        const bus = lite.bus(s.bus);
        expect(bus.servos.some((v) => v.id === s.id)).toBe(true);
        const m = await read16(bus, s.id, A.model);
        expect(m?.value).toBe(M1_LITE_SIM_MODEL_NUMBERS[s.model]);
      }
      // ping quảng bá: mỗi bus đúng số servo của bus đó
      for (const b of lite.layout.buses) {
        const n = specs.filter((s) => s.bus === b).length;
        const r = await transact(lite.bus(b), buildPacket(BROADCAST_ID, INST.PING, []), n);
        expect(r.size).toBe(n);
      }
      if (name === 'paired') {
        expect(specs.find((s) => s.name === 'arm_left_shoulder_lift_b')).toMatchObject({
          id: 12,
          sign: -1,
          model: 'sts3095',
        });
      }
    });
  }

  it('m1lite.sim.layout.reject: ID trùng trên một bus, model lạ, thiếu khớp bị từ chối', () => {
    const base = structuredClone(M1_LITE_SIM_LAYOUT_SAMPLES.single) as {
      arm: Record<string, { a: { id: number; model: string } }>;
      lift: { id: number };
    };
    const dup = structuredClone(base);
    dup.lift.id = 1;
    expect(() => parseM1LiteSimLayout(dup)).toThrow(/trùng/);
    const model = structuredClone(base);
    model.arm['arm_left_gripper']!.a.model = 'sts9999';
    expect(() => parseM1LiteSimLayout(model)).toThrow(/model/);
    const missing = structuredClone(base);
    delete missing.arm['arm_right_wrist_roll'];
    expect(() => parseM1LiteSimLayout(missing)).toThrow(/arm_right_wrist_roll/);
  });

  it('m1lite.sim.arm: tư thế đầu theo độ quanh zero; servo B theo dấu; người cầm chỉ đẩy được khớp tắt torque', async () => {
    const { lite, left } = make({
      layout: 'paired',
      pose: { arm_left_shoulder_lift: 10 },
      zeros: { arm_left_shoulder_lift: 2100 },
    });
    const r = await syncRead(left, A.present, 2, [2, 12]);
    expect(u16(r.get(2)!.data)).toBe(Math.round(2100 + (10 * 4096) / 360));
    expect(u16(r.get(12)!.data)).toBe(Math.round(2048 - (10 * 4096) / 360));
    expect(lite.setJoints({ arm_left_elbow_flex: 20 })).toEqual(['arm_left_elbow_flex']);
    await write(left, 3, A.torque, [1]);
    expect(lite.setJoints({ arm_left_elbow_flex: -20 })).toEqual([]);
    expect(lite.joints()['arm_left_elbow_flex']).toBeCloseTo(20, 6);
  });

  it('m1lite.sim.calibration: calibration đúng có servo tay (B là <khớp>_b) và bánh 0–4095 offset 0, không có lift', () => {
    const { lite } = make({ layout: 'paired' });
    const c = lite.calibration();
    expect(Object.keys(c)).not.toContain('lift_axis');
    expect(c['arm_left_elbow_flex_b']).toBeDefined();
    expect(c['base_back_wheel']).toEqual({
      id: 9,
      drive_mode: 0,
      homing_offset: 0,
      range_min: 0,
      range_max: 4095,
    });
    expect(c['arm_left_wrist_roll']).toMatchObject({ range_min: 0, range_max: 4095 });
    expect(c['arm_left_elbow_flex']!.homing_offset).toBe(1);
  });

  it('m1lite.sim.sweep: quét người cầm đưa khớp tắt torque tới hai chặn rồi về giữa; khớp bật torque đứng yên', async () => {
    const { lite, left, clock } = make();
    await write(left, 1, A.torque, [1]);
    lite.play({ kind: 'sweep', ms: 4000 });
    let lo = Infinity;
    let hi = -Infinity;
    for (let t = 0; t <= 4000; t += 50) {
      clock.advance(50);
      const q = lite.joints()['arm_left_elbow_flex']!;
      lo = Math.min(lo, q);
      hi = Math.max(hi, q);
      expect(lite.joints()['arm_left_shoulder_pan']).toBeCloseTo(0, 6);
    }
    expect(lo).toBeLessThan(-99);
    expect(hi).toBeGreaterThan(99);
    expect(lite.currentMotion.done).toBe(true);
  });
});

describe('ML.6 đế: bánh chế độ vận tốc, tư thế tích phân', () => {
  it('ml6.wheel: chế độ vận tốc theo Goal_Velocity có dấu, encoder quấn 0–4095, tắt torque thì dừng', async () => {
    const { left, clock } = make();
    await velocityMode(left, 8);
    setVelocities(left, { 8: -1000 });
    const p0 = (await read16(left, 8, A.present))!.value;
    clock.advance(3000);
    const v = (await read16(left, 8, A.vel))!.value;
    expect(decodeSignMagnitude(v, 15)).toBe(-1000);
    const p1 = (await read16(left, 8, A.present))!.value;
    expect((((p0 - 3000 - p1) % 4096) + 4096) % 4096).toBe(0);
    await write(left, 8, A.torque, [0]);
    const p2 = (await read16(left, 8, A.present))!.value;
    clock.advance(500);
    expect((await read16(left, 8, A.present))!.value).toBe(p2);
  });

  const cases = [
    { name: 'thẳng', v: { x: 0.12, y: 0, theta: 0 } },
    { name: 'ngang', v: { x: 0, y: -0.08, theta: 0 } },
    { name: 'cung', v: { x: 0.1, y: 0.05, theta: 30 } },
    { name: 'quay', v: { x: 0, y: 0, theta: -45 } },
  ];
  for (const c of cases) {
    it(`ml6.pose.${c.name}: lệnh hằng ${JSON.stringify(c.v)} 8 s → tư thế khớp nghiệm đóng của chuyển động vận tốc thân hằng`, async () => {
      const { lite, left, clock, wheelIds } = make();
      const omni = new OmniBase(M1_LITE_SIM_BASE);
      for (const id of wheelIds) await velocityMode(left, id);
      // lệnh thô làm tròn như `_degps_to_raw`; vận tốc thân thật là ảnh của lệnh đã làm tròn
      const raw = omni.bodyToWheelSteps(c.v).map(Math.round) as [number, number, number];
      const real = omni.wheelRawToBody(raw);
      expect(real.x).toBeCloseTo(c.v.x, 3);
      expect(real.y).toBeCloseTo(c.v.y, 3);
      expect(real.theta).toBeCloseTo(c.v.theta, 1);
      const t0 = clock.now();
      setVelocities(left, Object.fromEntries(wheelIds.map((id, i) => [id, raw[i]!])));
      const start = clock.now();
      const T = 8;
      // vòng đọc 30 Hz như runtime
      for (let k = 0; k < T * 30; k++) {
        clock.advance(1000 / 30);
        await syncRead(left, A.present, 2, wheelIds);
      }
      const end = start + T * 1000;
      clock.advance(end - clock.now());
      const p = lite.basePose();
      // nghiệm đóng, viết độc lập với integratePose
      const t = (end - start) / 1000;
      const w = (real.theta * Math.PI) / 180;
      const ex =
        Math.abs(w) < 1e-12
          ? real.x * t
          : (real.x * Math.sin(w * t) - real.y * (1 - Math.cos(w * t))) / w;
      const ey =
        Math.abs(w) < 1e-12
          ? real.y * t
          : (real.x * (1 - Math.cos(w * t)) + real.y * Math.sin(w * t)) / w;
      expect(p.x).toBeCloseTo(ex, 6);
      expect(p.y).toBeCloseTo(ey, 6);
      expect(p.thetaDeg).toBeCloseTo(real.theta * t, 6);
      expect(start - t0).toBeLessThan(1);
      const bv = lite.bodyVelocity();
      expect(bv.x).toBeCloseTo(real.x, 9);
      expect(bv.theta).toBeCloseTo(real.theta, 9);
    });
  }

  it('ml6.pose.accel: Acceleration ghi thanh ghi → vận tốc tăng theo dốc; quãng đi ít hơn đúng phần dốc', async () => {
    const { lite, left, clock, wheelIds } = make();
    const omni = new OmniBase(M1_LITE_SIM_BASE);
    for (const id of wheelIds) await velocityMode(left, id, 10); // 1000 bước/s²
    const raw = omni.bodyToWheelSteps({ x: 0.1, y: 0, theta: 0 }).map(Math.round);
    const real = omni.wheelRawToBody(raw as [number, number, number]);
    setVelocities(left, Object.fromEntries(wheelIds.map((id, i) => [id, raw[i]!])));
    const t0 = clock.now();
    clock.advance(5000);
    const p = lite.basePose();
    // mọi bánh cùng gia tốc nên bánh nhanh nhất tới đích muộn nhất; thân đi ít hơn x·t nhưng hơn x·(t − t_ramp)
    const tRamp = Math.max(...raw.map((r) => Math.abs(r))) / 1000;
    const t = (clock.now() - t0) / 1000;
    expect(p.x).toBeLessThan(real.x * t);
    expect(p.x).toBeGreaterThan(real.x * (t - tRamp) - 1e-9);
    expect(lite.bodyVelocity().x).toBeCloseTo(real.x, 9);
  });

  it('ml6.pose.circle: quay tròn đủ một vòng thì về đúng chỗ cũ', async () => {
    const { lite, left, clock, wheelIds } = make({ basePose: { x: 1, y: -2, thetaDeg: 90 } });
    const omni = new OmniBase(M1_LITE_SIM_BASE);
    for (const id of wheelIds) await velocityMode(left, id);
    const raw = omni.bodyToWheelSteps({ x: 0.1, y: 0, theta: 36 }).map(Math.round);
    const real = omni.wheelRawToBody(raw as [number, number, number]);
    setVelocities(left, Object.fromEntries(wheelIds.map((id, i) => [id, raw[i]!])));
    clock.advance((360 / real.theta) * 1000);
    const p = lite.basePose();
    expect(p.x).toBeCloseTo(1, 6);
    expect(p.y).toBeCloseTo(-2, 6);
    expect(p.thetaDeg).toBeCloseTo(450, 6);
  });

  it('ml6.integrate: integratePose bước nhỏ cộng dồn trùng một bước lớn (nghiệm đúng, không trôi)', () => {
    const v = { x: 0.2, y: -0.1, theta: 50 };
    let p = { x: 0, y: 0, thetaDeg: 10 };
    for (let i = 0; i < 1000; i++) p = integratePose(p, v, 0.003);
    const q = integratePose({ x: 0, y: 0, thetaDeg: 10 }, v, 3);
    expect(p.x).toBeCloseTo(q.x, 9);
    expect(p.y).toBeCloseTo(q.y, 9);
    expect(p.thetaDeg).toBeCloseTo(q.thetaDeg, 9);
  });
});

describe('ML.6 lift ảo', () => {
  it('ml6.lift: chế độ vận tốc, encoder quấn vòng, độ cao theo lead; công tắc dưới ấn ở 0 mm; chặn cứng có OVERLOAD', async () => {
    const { lite, left, clock } = make({ liftHeightMm: 30 });
    expect(lite.homeSwitchPressed()).toBe(false);
    await velocityMode(left, 11);
    const v = Math.round((-20 * 4096) / 131); // −20 mm/s
    setVelocities(left, { 11: v });
    let wraps = 0;
    let last = (await read16(left, 11, A.present))!.value;
    let pressedAt: number | null = null;
    for (let t = 0; t < 2000 && pressedAt === null; t++) {
      clock.advance(20);
      const p = (await read16(left, 11, A.present))!.value;
      if (p - last > 2048) wraps++;
      last = p;
      if (await lite.homeSwitch()) pressedAt = clock.now();
    }
    expect(pressedAt).not.toBeNull();
    expect(lite.liftHeightMm()).toBeLessThanOrEqual(0);
    expect(lite.liftHeightMm()).toBeGreaterThan(-0.5);
    // đi tiếp xuống chặn cứng −3 mm; tì vào chặn quá 1 s thì có OVERLOAD
    clock.advance(1500);
    expect(lite.liftHeightMm()).toBeCloseTo(-3, 6);
    const r = await read16(left, 11, A.load);
    expect(r!.error & OVERLOAD).toBe(OVERLOAD);
    expect(decodeSignMagnitude(r!.value, 10)).toBe(-1000);
    // lên 400 mm: quấn vòng nhiều lần, độ cao theo lead
    setVelocities(left, { 11: Math.round((100 * 4096) / 131) });
    last = (await read16(left, 11, A.present))!.value;
    for (let t = 0; t < 200; t++) {
      clock.advance(20);
      const p = (await read16(left, 11, A.present))!.value;
      if (last - p > 2048) wraps++;
      last = p;
    }
    expect(wraps).toBeGreaterThanOrEqual(2);
    expect(lite.liftHeightMm()).toBeCloseTo(
      -3 + (Math.round((100 * 4096) / 131) * 4 * 131) / 4096,
      3,
    );
    expect(((await read16(left, 11, A.load))!.error & OVERLOAD) === 0).toBe(true);
    // lên quá chặn trên
    clock.advance(3000);
    expect(lite.liftHeightMm()).toBeCloseTo(520, 6);
  });
});

describe('ML.6 lỗi giả', () => {
  it('ml6.fault.wheel_stall: bánh kẹt không quay, trả lời có OVERLOAD; tư thế đế theo hai bánh còn lại; clear thì quay lại', async () => {
    const { lite, left, clock, wheelIds } = make();
    for (const id of wheelIds) await velocityMode(left, id);
    const h = lite.inject({ kind: 'wheel_stall', wheel: 'base_back_wheel' });
    setVelocities(left, Object.fromEntries(wheelIds.map((id) => [id, 800])));
    const p0 = (await read16(left, 9, A.present))!;
    clock.advance(1000);
    const p1 = (await read16(left, 9, A.present))!;
    expect(p1.value).toBe(p0.value);
    expect(p1.error & OVERLOAD).toBe(OVERLOAD);
    expect(lite.bodyVelocity()).toEqual(
      new OmniBase(M1_LITE_SIM_BASE).wheelRawToBody([800, 0, 800]),
    );
    h.clear();
    expect(h.active).toBe(false);
    clock.advance(1000);
    const p2 = (await read16(left, 9, A.present))!;
    expect(p2.error & OVERLOAD).toBe(0);
    expect((p2.value - p1.value + 4096) % 4096).toBe(800);
  });

  it('ml6.fault.lift_stall: lift kẹt không chạy (công tắc không bao giờ ấn), OVERLOAD; clear thì chạy', async () => {
    const { lite, left, clock } = make({ liftHeightMm: 10 });
    await velocityMode(left, 11);
    const h = lite.inject({ kind: 'lift_stall' });
    setVelocities(left, { 11: -600 });
    clock.advance(5000);
    expect(lite.liftHeightMm()).toBeCloseTo(10, 6);
    expect(await lite.homeSwitch()).toBe(false);
    expect((await read16(left, 11, A.present))!.error & OVERLOAD).toBe(OVERLOAD);
    h.clear();
    clock.advance(5000);
    expect(await lite.homeSwitch()).toBe(true);
  });

  it('ml6.fault.lift_read_drop: lỡ đúng count gói đọc vị trí lift; servo khác trong cùng SYNC_READ vẫn trả lời; gói khác không bị lỡ', async () => {
    const { lite, left } = make();
    const h = lite.inject({ kind: 'lift_read_drop', count: 2 });
    // đọc thanh ghi khác của lift không tính lượt
    expect(await read16(left, 11, A.model)).not.toBeNull();
    expect(await read16(left, 11, A.present)).toBeNull();
    const r = await syncRead(left, A.present, 2, [8, 11]);
    expect([...r.keys()]).toEqual([8]);
    expect(h.active).toBe(false);
    expect(await read16(left, 11, A.present)).not.toBeNull();
    // không có count: lỡ tới khi clear
    const h2 = lite.inject({ kind: 'lift_read_drop' });
    for (let i = 0; i < 5; i++) expect(await read16(left, 11, A.present)).toBeNull();
    h2.clear();
    expect(await read16(left, 11, A.present)).not.toBeNull();
  });

  it('ml6.fault.power_servo: mất nguồn một servo → im lặng với mọi gói, thôi giữ lực; có nguồn lại → trả lời, torque tắt, EEPROM giữ', async () => {
    const { lite, left, clock } = make();
    await velocityMode(left, 8);
    setVelocities(left, { 8: 500 });
    const h = lite.inject({ kind: 'power_loss', servo: 'base_left_wheel' });
    expect(await transact(left, buildPacket(8, INST.PING, []), 1)).toHaveProperty('size', 0);
    const before = lite.servo('base_left_wheel').actualPosition;
    clock.advance(1000);
    expect(lite.servo('base_left_wheel').actualPosition).toBe(before);
    // servo khác cùng bus vẫn trả lời
    expect((await transact(left, buildPacket(9, INST.PING, []), 1)).size).toBe(1);
    h.clear();
    const t = await transact(left, buildPacket(8, INST.READ, [A.torque, 1]), 1);
    expect(t.get(8)!.data[0]).toBe(0);
    // Operating_Mode ghi khi Lock 0 thì đã vào EEPROM, còn sau mất nguồn
    const m = await transact(left, buildPacket(8, INST.READ, [A.mode, 1]), 1);
    expect(m.get(8)!.data[0]).toBe(1);
  });

  it('ml6.fault.power_bus: mất nguồn cả bus right → mọi servo bus đó im lặng, bus left không đổi; clear thì có lại', async () => {
    const { lite, left, right } = make();
    const h = lite.inject({ kind: 'power_loss', bus: 'right' });
    expect((await transact(right, buildPacket(BROADCAST_ID, INST.PING, []), 6)).size).toBe(0);
    expect((await transact(left, buildPacket(BROADCAST_ID, INST.PING, []), 10)).size).toBe(10);
    expect(lite.activeFaults).toEqual([{ kind: 'power_loss', bus: 'right' }]);
    h.clear();
    expect((await transact(right, buildPacket(BROADCAST_ID, INST.PING, []), 6)).size).toBe(6);
    expect(lite.activeFaults).toEqual([]);
  });

  it('ml6.fault.validate: lỗi giả trỏ servo, bánh, bus lạ bị từ chối', () => {
    const { lite } = make();
    expect(() => lite.inject({ kind: 'wheel_stall', wheel: 'lift_axis' })).toThrow(RangeError);
    expect(() => lite.inject({ kind: 'power_loss', bus: 'middle' })).toThrow(RangeError);
    expect(() => lite.inject({ kind: 'power_loss', servo: 'arm_left_wrist_yaw' })).toThrow(
      RangeError,
    );
    expect(() => lite.inject({ kind: 'lift_read_drop', count: 0 })).toThrow(RangeError);
  });
});
