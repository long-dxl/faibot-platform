// SPDX-License-Identifier: Apache-2.0
// Plugin `faibot_m1_lite` (lane m1lite-hal) trên bus ảo, cả cấu hình single và paired. Một file vì bus ảo dựng tại
// đây (ranh giới gói: HAL chỉ được nhập sim/transport trong file test):
// - rig: một `VirtualStsBus` mỗi bus của file cấu hình, chung đồng hồ, đủ ID; lift ảo chế độ vận tốc có bộ đếm nhiều
//   vòng, công tắc dưới, chặn cứng (robot ảo đầy đủ `VirtualM1Lite` là việc của gói sim sau);
// - khai 16 khớp (mục 1.2), ML.14 cổng phần cứng thật, đọc/ghi, ML.4 calibration LeRobot và configure bánh;
// - ML.3 dừng khẩn (hai bus, bus bận, bus treo, Goal_Velocity 0 đi sau), mất nguồn servo, cặp ghép đôi;
// - ML.5 lift với cấu hình test có khai `lift`.
import type {
  BaseCapabilities,
  LeRobotCalibration,
  LiftCapabilities,
  SerialTransport,
} from '@faibotic/contracts';
import { BASE_VELOCITY_KEYS, VIRTUAL_MOTOR_ID } from '@faibotic/contracts';
import {
  ManualClock,
  RealClock,
  VirtualServo,
  VirtualStsBus,
  type FaultRule,
  type VbusRequest,
  type VirtualServoOptions,
} from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { describe, expect, it } from 'vitest';
import {
  clampLiftTarget,
  createM1LitePlugin,
  LiftCounter,
  liftVelocityRaw,
  m1LiteBusIds,
  m1LiteCalibrationServos,
  M1LiteLayoutError,
  m1LitePhysicalServos,
  M1_LITE_FEATURES,
  M1_LITE_HARDWARE_READY,
  M1_LITE_LAYOUT_SAMPLES,
  M1_LITE_LIMITS_PROVISIONAL,
  M1_LITE_PROVISIONAL_LIMITS,
  M1_LITE_ROBOT_TYPE,
  M1_LITE_SERVO_MODELS,
  M1_LITE_TORQUE_CHECK_EVERY,
  M1_LITE_WHEEL_TORQUE_LIMIT,
  resolveM1LiteLayout,
  type M1LiteArmDevice,
  type M1LiteLayout,
  type M1LiteLiftOptions,
} from '../src/plugins/m1-lite/index.ts';
import pairedLayout from '../src/plugins/m1-lite/layouts/paired.json' with { type: 'json' };

// ---------- rig ----------

const REV = 4096;

/** Lift ảo chế độ vận tốc, đếm nhiều vòng, công tắc dưới ở vị trí 0 (bước tuyệt đối). */
export class LiftSim extends VirtualServo {
  private absPos: number;
  private t: number | null = null;
  /** Chặn cứng dưới, trên (bước tuyệt đối). */
  readonly lo: number;
  readonly hi: number;
  /** Công tắc dưới ấn khi vị trí ≤ ngưỡng này. */
  readonly switchAt = 0;

  constructor(
    o: VirtualServoOptions & { readonly abs: number; readonly lo: number; readonly hi: number },
  ) {
    super(o);
    this.absPos = o.abs;
    this.lo = o.lo;
    this.hi = o.hi;
    this.sync();
    this.flash.set(this.mem.subarray(0, this.flash.length));
  }

  /** Vị trí tuyệt đối (bước). */
  get abs(): number {
    return this.absPos;
  }

  set abs(v: number) {
    this.absPos = Math.min(this.hi, Math.max(this.lo, v));
    this.sync();
  }

  get pressed(): boolean {
    return this.absPos <= this.switchAt;
  }

  override update(nowMs: number): void {
    super.update(nowMs);
    if (this.t !== null && nowMs > this.t) {
      const on = this.getRaw('Torque_Enable') !== 0 && this.getRaw('Operating_Mode') === 1;
      if (on && !this.stalled) {
        this.absPos += (this.get('Goal_Velocity') * (nowMs - this.t)) / 1000;
        this.absPos = Math.min(this.hi, Math.max(this.lo, this.absPos));
      }
    }
    if (this.t === null || nowMs > this.t) this.t = nowMs;
    this.sync();
  }

  override refresh(): void {
    super.refresh();
    this.sync();
  }

  override powerCycle(): void {
    super.powerCycle();
    this.sync();
  }

  private sync(): void {
    if (this.absPos === undefined) return;
    this.set('Present_Position', ((Math.round(this.absPos) % REV) + REV) % REV);
  }
}

/** Tuỳ chọn dựng rig. */
export interface RigOptions {
  /** `'single'`, `'paired'` hoặc JSON thô của một file cấu hình. */
  readonly layout?: unknown;
  /** Luật lỗi giả theo bus. */
  readonly faults?: Readonly<Record<string, readonly FaultRule[]>>;
  readonly dropRequest?: Readonly<Record<string, (r: VbusRequest) => boolean>>;
  /** Mở lift (cấu hình test). */
  readonly lift?: boolean | Partial<M1LiteLiftOptions>;
  readonly base?: boolean;
  /** Vị trí lift ban đầu (bước tuyệt đối trên công tắc). */
  readonly liftAbs?: number;
  /** Không nạp calibration. */
  readonly noCalibration?: boolean;
  /** Đồng hồ thật (đo thời gian dừng khẩn khi bus treo). */
  readonly real?: boolean;
  /** Lần chờ ngắn nhất của bus ảo và plugin (ms), như `setTimeout` bị kẹp trong worker của trình duyệt. */
  readonly minSleepMs?: number;
}

/** Lift test: lead 131 mm/vòng như AlohaMini2, trần 100 mm/s, về gốc 20 mm/s, công tắc ở 0 mm. */
export const TEST_LIFT_CAPS: LiftCapabilities = {
  minMm: 0,
  maxMm: 500,
  maxLeadMm: 50,
  stepMmPerTick: 5,
  homingTimeoutMs: 15_000,
};

/** Đế test (số giả, chỉ để đi đường `configure` bánh). */
export const TEST_BASE: BaseCapabilities = {
  wheelRadiusM: 0.05,
  baseRadiusM: 0.125,
  wheels: [
    { servo: 'base_left_wheel', angleDeg: 150 },
    { servo: 'base_back_wheel', angleDeg: 270 },
    { servo: 'base_right_wheel', angleDeg: 30 },
  ],
  maxWheelRaw: 3000,
  limits: [
    {
      upToHeightMm: 500,
      linearMps: 0.2,
      angularDps: 60,
      linearAccelMps2: 0.5,
      angularAccelDps2: 90,
    },
  ],
  accelerationReg: 40,
};

/** Calibration hợp lệ: tay offset 0, biên 1024–3072 (kẹp 1500–2800), bánh 0–4095. */
export function testCalibration(layout: M1LiteLayout): LeRobotCalibration {
  const out: Record<string, LeRobotCalibration[string]> = {};
  for (const s of m1LiteCalibrationServos(layout)) {
    const grip = s.name.includes('_gripper');
    out[s.name] =
      s.role === 'wheel'
        ? { id: s.id, drive_mode: 0, homing_offset: 0, range_min: 0, range_max: 4095 }
        : {
            id: s.id,
            drive_mode: 0,
            homing_offset: 0,
            range_min: grip ? 1500 : 1024,
            range_max: grip ? 2800 : 3072,
          };
  }
  return out;
}

export async function makeRig(o: RigOptions = {}) {
  const raw =
    o.layout === undefined || o.layout === 'single' || o.layout === 'paired'
      ? M1_LITE_LAYOUT_SAMPLES[o.layout === 'paired' ? 'paired' : 'single']
      : o.layout;
  const layout = resolveM1LiteLayout(raw);
  const busLayout = layout;
  // Đồng hồ thật chỉ cho test đo thời gian; các test đó không gọi `advance`.
  // Đồng hồ giả `ordered`: hai bus chờ chồng nhau (đọc song song) dậy theo đúng thứ tự thời gian.
  const clock: ManualClock = o.real
    ? (new RealClock() as unknown as ManualClock)
    : new ManualClock(0, { ordered: true });
  const min = o.minSleepMs ?? 0;
  const timing = { now: () => clock.now(), sleep: (ms: number) => clock.sleep(Math.max(min, ms)) };
  const phys = m1LitePhysicalServos(busLayout);
  const ids = m1LiteBusIds(busLayout);
  const buses: Record<string, VirtualStsBus> = {};
  for (const b of layout.buses) {
    buses[b] = new VirtualStsBus({
      ids: ids[b]!,
      clock: timing,
      ...(o.faults?.[b] ? { faults: o.faults[b] } : {}),
      ...(o.dropRequest?.[b] ? { dropRequest: o.dropRequest[b] } : {}),
    });
    for (const s of phys.filter((x) => x.bus === b)) {
      const i = buses[b].servos.findIndex((v) => v.id === s.id);
      if (s.role === 'lift') {
        const lift = new LiftSim({
          id: s.id,
          abs: o.liftAbs ?? REV + 500,
          lo: -300,
          hi: 40 * REV,
        });
        lift.update(clock.now());
        buses[b].servos[i] = lift;
      }
      const v = buses[b].servos[i]!;
      v.setRaw('Model_Number', M1_LITE_SERVO_MODELS[s.model]!.modelNumber);
      v.flash.set(v.mem.subarray(0, v.flash.length));
    }
  }
  const liftSim = (): LiftSim => buses[busLayout.lift!.bus]!.servo(busLayout.lift!.id) as LiftSim;
  const liftOpts: M1LiteLiftOptions | undefined = o.lift
    ? {
        caps: TEST_LIFT_CAPS,
        leadMmPerRev: 131,
        direction: 1,
        maxSpeedMmS: 100,
        kpPerS: 4,
        homingSpeedMmS: 20,
        switchHeightMm: 0,
        torqueLimit: 600,
        homeSwitch: () => Promise.resolve(liftSim().pressed),
        ...(typeof o.lift === 'object' ? o.lift : {}),
      }
    : undefined;
  const plugin = createM1LitePlugin({
    layout: raw,
    clock: timing,
    ...(liftOpts ? { lift: liftOpts } : {}),
    ...(o.base ? { base: TEST_BASE } : {}),
  });
  const transports: Record<string, FakeSerialTransport> = {};
  for (const b of layout.buses) {
    transports[b] = new FakeSerialTransport(buses[b]!);
    await transports[b].open({ baudRate: 1_000_000 });
  }
  const dev = (await plugin.connect({ transports })) as M1LiteArmDevice;
  if (!o.noCalibration) await dev.applyCalibration(testCalibration(layout));
  const servo = (name: string) => {
    const s = phys.find((x) => x.name === name)!;
    return buses[s.bus]!.servo(s.id)!;
  };
  // hai mẫu và mọi cấu hình test đều có bus `left`, `right`
  type Two<T> = Record<string, T> & { readonly left: T; readonly right: T };
  return {
    layout,
    clock,
    buses: buses as Two<VirtualStsBus>,
    plugin,
    dev,
    transports: transports as Two<FakeSerialTransport>,
    liftSim,
    servo,
    phys,
  };
}

export type Rig = Awaited<ReturnType<typeof makeRig>>;

/** Đặt mọi servo tay về vị trí thô. */
export function placeArm(rig: Rig, raw: number): void {
  for (const s of rig.phys) {
    if (s.role === 'arm' || s.role === 'pair_b') rig.servo(s.name).setActual(raw, rig.clock.now());
  }
}

// ---------- khai báo, ML.14, đọc/ghi, ML.4 ----------

{
  const WRITE = 0x03;
  const SYNC_READ = 0x82;
  const SYNC_WRITE = 0x83;
  const LAYOUTS = ['single', 'paired'] as const;

  const keyOf = (j: { name: string; key?: string }) => j.key ?? `${j.name}.pos`;

  /** Mọi ID mà một gói chạm tới (theo ID gói, hoặc danh sách trong SYNC_READ/SYNC_WRITE). */
  function touched(r: { id: number; instruction: number; params: Uint8Array }): number[] {
    if (r.instruction === SYNC_READ) return [...r.params.slice(2)];
    if (r.instruction === SYNC_WRITE) {
      const len = r.params[1]!;
      const ids: number[] = [];
      for (let i = 2; i < r.params.length; i += len + 1) ids.push(r.params[i]!);
      return ids;
    }
    return [r.id];
  }

  function packetsTo(rig: Rig, name: string, from = 0) {
    const s = rig.phys.find((x) => x.name === name)!;
    return rig.buses[s.bus]!.received.slice(from).filter((r) => touched(r).includes(s.id));
  }

  /** Lệnh ghi (WRITE, SYNC_WRITE) tới một servo: [địa chỉ, byte giá trị đầu]. */
  function writesTo(rig: Rig, name: string, from = 0): [number, number][] {
    const s = rig.phys.find((x) => x.name === name)!;
    const out: [number, number][] = [];
    for (const r of rig.buses[s.bus]!.received.slice(from)) {
      if (r.instruction === WRITE && r.id === s.id) out.push([r.params[0]!, r.params[1]!]);
      if (r.instruction === SYNC_WRITE) {
        const len = r.params[1]!;
        for (let i = 2; i < r.params.length; i += len + 1) {
          if (r.params[i] === s.id) out.push([r.params[0]!, r.params[i + 1]!]);
        }
      }
    }
    return out;
  }

  describe('m1lite.decl: khai báo plugin', () => {
    for (const name of LAYOUTS) {
      it(`m1lite.decl.${name}: 16 khớp đúng tên và thứ tự mục 1.2; trục đế ảo; lift khoá; bánh là auxServos`, async () => {
        const { plugin, layout } = await makeRig({ layout: name, noCalibration: true });
        expect(plugin.type).toBe(M1_LITE_ROBOT_TYPE);
        expect(plugin.joints.map(keyOf)).toEqual(M1_LITE_FEATURES);
        const vel = plugin.joints.filter((j) => j.command === 'velocity');
        expect(vel.map(keyOf)).toEqual([...BASE_VELOCITY_KEYS]);
        for (const j of vel) {
          expect(j.motorId).toBe(VIRTUAL_MOTOR_ID);
          expect(j.servos ?? j.bus ?? j.limits).toBeUndefined();
        }
        const lift = plugin.joints[15]!;
        expect(lift).toMatchObject({ name: 'lift_axis', key: 'lift_axis.height_mm', locked: true });
        expect(lift.motorId).toBe(layout.lift!.id);
        expect(plugin.capabilities.base).toBeUndefined();
        expect(plugin.capabilities.lift).toBeUndefined();
        expect(plugin.capabilities.calibrationFormat).toBeUndefined();
        expect(plugin.capabilities.buses).toEqual(['left', 'right']);
        expect(plugin.auxServos!.map((s) => [s.name, s.bus, s.motorId])).toEqual([
          ['base_left_wheel', 'left', 8],
          ['base_back_wheel', 'left', 9],
          ['base_right_wheel', 'left', 10],
        ]);
        const paired = plugin.joints.filter((j) => j.servos && j.servos.length === 2);
        expect(paired.map((j) => j.name)).toEqual(
          name === 'single'
            ? []
            : [
                'arm_left_shoulder_lift',
                'arm_left_elbow_flex',
                'arm_right_shoulder_lift',
                'arm_right_elbow_flex',
              ],
        );
        for (const j of paired) {
          expect(j.servos![0]).toMatchObject({ name: j.name, motorId: j.motorId, bus: j.bus });
          expect(j.servos![1]).toMatchObject({ name: `${j.name}_b`, mirrored: true, bus: j.bus });
        }
      });
    }

    it('m1lite.decl.limits: giới hạn mềm tay lấy từ một bảng duy nhất (P-L, còn tạm DK-N38/R-8), hai tay như nhau', () => {
      const p = createM1LitePlugin();
      expect(M1_LITE_LIMITS_PROVISIONAL).toBe(true);
      for (const j of p.joints.slice(0, 12)) {
        const short = j.name.replace(
          /^arm_(left|right)_/,
          '',
        ) as keyof typeof M1_LITE_PROVISIONAL_LIMITS;
        expect(j.limits).toEqual(M1_LITE_PROVISIONAL_LIMITS[short]);
        expect(j.norm).toBe(short === 'gripper' ? 'range_0_100' : 'degrees');
      }
      expect(Object.isFrozen(M1_LITE_PROVISIONAL_LIMITS)).toBe(true);
    });

    it('m1lite.decl.default: không chỉ định file thì là single; file sai thì từ chối tạo plugin (fail closed)', () => {
      const p = createM1LitePlugin();
      expect(p.joints.some((j) => j.servos)).toBe(false);
      expect(() => createM1LitePlugin({ layout: { format: 'x' } })).toThrow(M1LiteLayoutError);
    });

    it('m1lite.decl.lift_opts: tuỳ chọn lift có số không hữu hạn hay âm bị từ chối', () => {
      const lift = {
        caps: { minMm: 0, maxMm: 100, maxLeadMm: 50, stepMmPerTick: 5, homingTimeoutMs: 1000 },
        leadMmPerRev: 131,
        direction: 1 as const,
        maxSpeedMmS: 100,
        kpPerS: 4,
        homingSpeedMmS: 20,
        switchHeightMm: 0,
        torqueLimit: 600,
        homeSwitch: () => Promise.resolve(false),
      };
      expect(() => createM1LitePlugin({ lift })).not.toThrow();
      for (const bad of [
        { leadMmPerRev: Number.NaN },
        { maxSpeedMmS: -1 },
        { kpPerS: 0 },
        { torqueLimit: 2000 },
        { direction: 2 },
        { maxMissedReads: 1.5 },
        { switchHeightMm: Number.POSITIVE_INFINITY },
      ]) {
        expect(
          () => createM1LitePlugin({ lift: { ...lift, ...bad } as typeof lift }),
          JSON.stringify(bad),
        ).toThrow(TypeError);
      }
      const p = createM1LitePlugin({ lift });
      expect(p.capabilities.lift).toEqual(lift.caps);
      expect(p.joints[15]).toMatchObject({ limits: { min: 0, max: 100 } });
      expect(p.joints[15]!.locked).toBeUndefined();
    });
  });

  describe('ML.14 cổng phần cứng thật', () => {
    /** Transport "thật" bọc một transport ảo, đếm byte gửi đi. */
    function realLike(inner: SerialTransport): SerialTransport & { writes: number } {
      const t = {
        kind: 'webserial' as const,
        writes: 0,
        open: (o: { baudRate: number }) => inner.open(o),
        write: (b: Uint8Array) => {
          t.writes++;
          return inner.write(b);
        },
        read: (n: number, ms: number) => inner.read(n, ms),
        discardInput: () => inner.discardInput(),
        close: () => inner.close(),
      };
      return t;
    }

    it('ml14.flag: cờ M1_LITE_HARDWARE_READY đang tắt', () => {
      expect(M1_LITE_HARDWARE_READY).toBe(false);
    });

    for (const name of LAYOUTS) {
      it(`ml14.${name}: một bus là transport thật → connect ném hal.config_mismatch trước mọi gói; bus ảo thì chạy`, async () => {
        const rig = await makeRig({ layout: name, noCalibration: true });
        const before = Object.values(rig.buses).map((b) => b.received.length);
        for (const bad of ['left', 'right'] as const) {
          const left = bad === 'left' ? realLike(rig.transports.left) : rig.transports.left;
          const right = bad === 'right' ? realLike(rig.transports.right) : rig.transports.right;
          await expect(rig.plugin.connect({ transports: { left, right } })).rejects.toMatchObject({
            code: 'hal.config_mismatch',
            detail: { reason: 'm1_lite_hardware_not_ready', bus: bad },
          });
          expect((bad === 'left' ? left : right) as unknown as { writes: number }).toMatchObject({
            writes: 0,
          });
        }
        expect(Object.values(rig.buses).map((b) => b.received.length)).toEqual(before);
        // thiếu một bus: hal.motor_missing, cũng không gói nào
        await expect(
          rig.plugin.connect({ transports: { left: rig.transports.left } }),
        ).rejects.toMatchObject({
          code: 'hal.motor_missing',
          detail: { bus: 'right' },
        });
        expect(Object.values(rig.buses).map((b) => b.received.length)).toEqual(before);
      });
    }
  });

  describe('m1lite.io: đọc, ghi trên bus ảo', () => {
    for (const name of LAYOUTS) {
      it(`m1lite.io.state.${name}: readState trả đủ 16 khoá, tay 0 ở tư thế calibrate, đế 0, lift khoá = hằng 0 (như plugin Python)`, async () => {
        const { dev } = await makeRig({ layout: name });
        const s = await dev.readState();
        expect(Object.keys(s)).toEqual(M1_LITE_FEATURES);
        for (const k of M1_LITE_FEATURES.slice(0, 12)) {
          expect(s[k], k).toBeCloseTo(k.endsWith('gripper.pos') ? 42.1538 : 0, 3);
        }
        expect([s['x.vel'], s['y.vel'], s['theta.vel']]).toEqual([0, 0, 0]);
        expect(s['lift_axis.height_mm']).toBe(0);
      });

      it(`m1lite.io.action.${name}: một SYNC_WRITE Goal_Position mỗi bus; servo B nhận goal theo dấu; kẹp giới hạn mềm P-L; .vel và lift khoá bị bỏ`, async () => {
        const rig = await makeRig({ layout: name });
        const { dev, buses } = rig;
        await dev.setTorque(true);
        const marks = Object.fromEntries(
          Object.entries(buses).map(([b, v]) => [b, v.received.length]),
        );
        await dev.sendAction({
          'arm_left_shoulder_lift.pos': 10,
          'arm_right_elbow_flex.pos': 140,
          'arm_left_gripper.pos': 50,
          'x.vel': 0.1,
          'theta.vel': 0,
          'lift_axis.height_mm': 100,
        });
        expect([...dev.lastRejected()].sort()).toEqual([
          'lift_axis.height_mm',
          'theta.vel',
          'x.vel',
        ]);
        expect(dev.lastClamped()).toEqual(['arm_right_elbow_flex.pos']);
        for (const [b, v] of Object.entries(buses)) {
          const sent = v.received.slice(marks[b]);
          expect(
            sent.map((r) => [r.instruction, r.params[0]]),
            b,
          ).toEqual([[SYNC_WRITE, 42]]);
        }
        // không gói nào tới bánh hay lift
        for (const n of ['base_left_wheel', 'base_back_wheel', 'base_right_wheel', 'lift_axis']) {
          expect(packetsTo(rig, n, marks['left']).length, n).toBe(0);
        }
        rig.clock.advance(2000);
        const s = await dev.readState();
        expect(s['arm_left_shoulder_lift.pos']).toBeCloseTo(10, 0);
        expect(s['arm_right_elbow_flex.pos']).toBeCloseTo(
          dev.commandBounds()['arm_right_elbow_flex.pos']!.max,
          0,
        );
        if (name === 'paired') {
          const a = rig.servo('arm_left_shoulder_lift').get('Goal_Position') - 2048;
          const b = rig.servo('arm_left_shoulder_lift_b').get('Goal_Position') - 2048;
          expect(a).toBeGreaterThan(100);
          expect(Math.abs(a + b)).toBeLessThanOrEqual(1);
          expect(dev.pairDiffDeg['arm_left_shoulder_lift']).toBeLessThan(0.2);
        }
        await expect(dev.sendAction({ 'arm_left_wrist_yaw.pos': 0 })).rejects.toMatchObject({
          code: 'hal.motor_missing',
        });
      });
    }

    it('m1lite.io.bounds: commandBounds = giới hạn mềm P-L giao khoảng servo biểu diễn được; không có trục đế, lift khoá', async () => {
      const { dev } = await makeRig({ layout: 'paired' });
      const b = dev.commandBounds();
      expect(Object.keys(b)).toEqual(M1_LITE_FEATURES.slice(0, 12));
      expect(b['arm_left_shoulder_pan.pos']).toEqual({ min: -70, max: 70 });
      expect(b['arm_left_shoulder_lift.pos']).toEqual({ min: -80, max: 48.5 });
      // cuộn: biên calibration của rig (≈ ±90°) hẹp hơn giới hạn mềm ±160° nên biên lệnh là biên calibration
      expect(b['arm_left_wrist_roll.pos']!.min).toBeCloseTo(-90.022, 2);
      expect(b['arm_left_wrist_roll.pos']!.max).toBeLessThan(160);
      expect(b['arm_left_gripper.pos']).toEqual({ min: 0, max: 100 });
      const { dev: bare } = await makeRig({ noCalibration: true });
      expect(bare.commandBounds()).toEqual({});
      await expect(bare.readState()).rejects.toMatchObject({ code: 'hal.not_calibrated' });
      await expect(bare.sendAction({})).rejects.toMatchObject({ code: 'hal.not_calibrated' });
    });

    it('m1lite.io.soft: bật torque khi tay ngoài giới hạn mềm → hal.out_of_soft_limits, không servo nào bật', async () => {
      const rig = await makeRig();
      placeArm(rig, 2048 + 1138); // ≈ 100°: ngoài vai (≤ 48,5°) và pan (≤ 70°)
      await expect(rig.dev.setTorque(true)).rejects.toMatchObject({
        code: 'hal.out_of_soft_limits',
      });
      expect(await rig.dev.readTorque()).toBe(false);
    });
  });

  describe('ML.4 calibration LeRobot và configure', () => {
    for (const name of LAYOUTS) {
      it(`ml4.cal.${name}: calibrate kiểu LeRobot → file gồm servo tay (B là <khớp>_b), bánh offset 0 biên 0–4095, không có lift; ghi xuống servo`, async () => {
        const rig = await makeRig({ layout: name, noCalibration: true });
        const { dev, plugin } = rig;
        const proc = plugin.calibration;
        await proc.runStep(dev, 'prepare');
        placeArm(rig, 2100);
        await proc.runStep(dev, 'center');
        let n = 0;
        await proc.runStep(dev, 'range', {
          onRange: () => {
            n++;
            if (n === 1) placeArm(rig, 1500);
            else if (n === 2) placeArm(rig, 2700);
            else if (n === 3) void proc.stopRecording(dev);
          },
        });
        const cal = await proc.finish(dev);
        expect(Object.keys(cal)).toEqual(m1LiteCalibrationServos(rig.layout).map((s) => s.name));
        expect(Object.keys(cal)).not.toContain('lift_axis');
        for (const w of ['base_left_wheel', 'base_back_wheel', 'base_right_wheel']) {
          expect(cal[w]).toMatchObject({
            homing_offset: 0,
            range_min: 0,
            range_max: 4095,
            drive_mode: 0,
          });
          // bánh không bị đổi Operating_Mode, không ghi biên độ
          expect(rig.servo(w).getRaw('Operating_Mode')).toBe(0);
        }
        for (const r of ['arm_left_wrist_roll', 'arm_right_wrist_roll']) {
          expect(cal[r]).toMatchObject({ homing_offset: 53, range_min: 0, range_max: 4095 });
        }
        expect(cal['arm_left_elbow_flex']).toMatchObject({
          homing_offset: 53,
          range_min: 1500 - 53,
          range_max: 2700 - 53,
        });
        if (name === 'paired')
          expect(cal['arm_right_elbow_flex_b']).toMatchObject({ id: 13, homing_offset: 53 });
        expect(proc.validate(cal)).toEqual([]);
        // servo mang đúng số, lift không bị đụng
        expect(rig.servo('arm_left_elbow_flex').get('Homing_Offset')).toBe(53);
        expect(rig.servo('base_back_wheel').getRaw('Max_Position_Limit')).toBe(4095);
        expect(
          packetsTo(rig, 'lift_axis').filter(
            (r) => r.instruction === WRITE && r.params[0] !== 40 && r.params[0] !== 55,
          ),
        ).toEqual([]);
        expect(dev.currentCalibration).toEqual(cal);
        await dev.useCalibration(cal);
      });
    }

    it('ml4.validate: bánh có offset ≠ 0 hay biên khác 0–4095 → hal.calibration_invalid; file thiếu servo B → hal.calibration_mismatch', async () => {
      const rig = await makeRig({ layout: 'paired', noCalibration: true });
      const cal = testCalibration(rig.layout);
      const proc = rig.plugin.calibration;
      expect(proc.validate(cal)).toEqual([]);
      expect(
        proc.validate({
          ...cal,
          base_back_wheel: { ...cal['base_back_wheel']!, homing_offset: 3 },
        }),
      ).toEqual([{ motor: 'base_back_wheel', level: 'error', code: 'hal.calibration_invalid' }]);
      expect(
        proc.validate({ ...cal, base_left_wheel: { ...cal['base_left_wheel']!, range_max: 4000 } }),
      ).toHaveLength(1);
      const noB = { ...cal };
      delete noB['arm_left_elbow_flex_b'];
      await expect(rig.dev.applyCalibration(noB)).rejects.toMatchObject({
        code: 'hal.calibration_mismatch',
      });
      const withLift = {
        ...cal,
        lift_axis: { id: 11, drive_mode: 0, homing_offset: 0, range_min: 0, range_max: 4095 },
      };
      await expect(rig.dev.applyCalibration(withLift)).rejects.toMatchObject({
        code: 'hal.calibration_mismatch',
      });
    });

    it('ml4.configure.locked: đế khoá → bánh chỉ nhận Torque_Enable 0; không gói nào tới lift; tay bật torque', async () => {
      const rig = await makeRig({ layout: 'paired', lift: true });
      const mark = rig.buses.left.received.length;
      await rig.dev.configure();
      expect(packetsTo(rig, 'lift_axis', mark)).toEqual([]);
      for (const w of ['base_left_wheel', 'base_back_wheel', 'base_right_wheel']) {
        const ws = writesTo(rig, w, mark);
        expect(ws.length, w).toBeGreaterThan(0);
        expect(
          ws.every(([a, v]) => a === 40 && v === 0),
          w,
        ).toBe(true);
        expect(rig.servo(w).getRaw('Torque_Enable')).toBe(0);
        expect(rig.servo(w).getRaw('Operating_Mode')).toBe(0);
      }
      expect(rig.servo('arm_left_elbow_flex_b').getRaw('Torque_Enable')).toBe(1);
      expect(rig.servo('arm_left_elbow_flex').getRaw('P_Coefficient')).toBe(16);
      expect(rig.dev.wheelsEnabled).toBe(false);
    });

    it('ml4.configure.base: đế mở (cấu hình test) → bánh Torque 0, Lock 0, Operating_Mode vận tốc (EEPROM, còn sau mất nguồn), Acceleration, Torque_Limit, đọc lại, rồi bật torque và Lock 1', async () => {
      const rig = await makeRig({ base: true });
      const mark = rig.buses.left.received.length;
      await rig.dev.configure();
      for (const w of ['base_left_wheel', 'base_back_wheel', 'base_right_wheel']) {
        const s = rig.servo(w);
        expect([
          s.getRaw('Operating_Mode'),
          s.getRaw('Acceleration'),
          s.getRaw('Torque_Limit'),
        ]).toEqual([1, TEST_BASE.accelerationReg, M1_LITE_WHEEL_TORQUE_LIMIT]);
        expect([s.getRaw('Torque_Enable'), s.getRaw('Lock'), s.get('Goal_Velocity')]).toEqual([
          1, 1, 0,
        ]);
        // thứ tự: tắt torque, mở Lock trước khi ghi Operating_Mode; Lock 1 sau khi bật torque
        const ps = packetsTo(rig, w, mark);
        const ws = writesTo(rig, w, mark);
        const idx = (a: number, v: number) => ws.findIndex(([x, y]) => x === a && y === v);
        const te0 = idx(40, 0);
        const lk0 = idx(55, 0);
        const mode = idx(33, 1);
        const te1 = idx(40, 1);
        const lk1 = idx(55, 1);
        expect(te0).toBeGreaterThanOrEqual(0);
        expect(te0).toBeLessThan(mode);
        expect(lk0).toBeLessThan(mode);
        expect(mode).toBeLessThan(te1);
        expect(te1).toBeLessThan(lk1);
        // đọc lại cả ba
        for (const reg of [33, 41, 48]) {
          expect(
            ps.some(
              (r) => (r.instruction === SYNC_READ || r.instruction === 0x02) && r.params[0] === reg,
            ),
            String(reg),
          ).toBe(true);
        }
      }
      expect(rig.dev.wheelsEnabled).toBe(true);
      rig.buses.left.powerCycle();
      expect(rig.servo('base_left_wheel').getRaw('Operating_Mode')).toBe(1);
    });

    it('ml4.configure.mismatch: servo bánh nuốt lệnh ghi Acceleration → hal.config_mismatch, bánh không bật torque', async () => {
      const rig = await makeRig({
        base: true,
      });
      // servo nhận lệnh nhưng giữ giá trị khác (đọc lại lệch)
      const s = rig.servo('base_back_wheel');
      const orig = s.writeBytes.bind(s);
      s.writeBytes = (addr, data) => orig(addr, addr === 41 ? [7] : data);
      await expect(rig.dev.configure()).rejects.toMatchObject({ code: 'hal.config_mismatch' });
      expect(rig.dev.wheelsEnabled).toBe(false);
      for (const w of ['base_left_wheel', 'base_back_wheel', 'base_right_wheel']) {
        expect(rig.servo(w).getRaw('Torque_Enable'), w).toBe(0);
      }
    });
  });
}

// ---------- ML.3, cặp ----------

{
  const WRITE = 0x03;
  const SYNC_READ = 0x82;
  const SYNC_WRITE = 0x83;
  const LAYOUTS = ['single', 'paired'] as const;

  const isBroadcastOff = (r: { id: number; instruction: number; params: Uint8Array }) =>
    r.id === 0xfe && r.instruction === WRITE && r.params[0] === 40 && r.params[1] === 0;
  const isVelZero = (r: { instruction: number; params: Uint8Array }) =>
    r.instruction === SYNC_WRITE && r.params[0] === 46;

  /** Bật torque mọi servo ảo (như đang giữ lực, kể cả bánh và lift đang chạy từ phiên trước). */
  function allOn(rig: Rig): void {
    for (const b of Object.values(rig.buses))
      for (const s of b.servos) s.setRaw('Torque_Enable', 1);
  }

  function torqueByName(rig: Rig): Record<string, number> {
    return Object.fromEntries(
      rig.phys.map((s) => [s.name, rig.servo(s.name).getRaw('Torque_Enable')]),
    );
  }

  describe('ML.3 dừng khẩn', () => {
    for (const name of LAYOUTS) {
      it(`ml3.all.${name}: gói quảng bá trên cả hai bus, mọi servo trong file (tay, B, bánh, lift) tắt, có xác nhận, ≤ 400 ms`, async () => {
        const rig = await makeRig({ layout: name, lift: true });
        await rig.dev.setTorque(true);
        allOn(rig);
        const t0 = rig.clock.now();
        const report = await rig.dev.emergencyTorqueOff();
        expect(rig.clock.now() - t0).toBeLessThanOrEqual(400);
        expect(report).toEqual({ sent: true, confirmed: true, unconfirmed: [] });
        for (const b of rig.layout.buses) {
          expect(rig.buses[b]!.received.some(isBroadcastOff), b).toBe(true);
          // đọc lại đúng mọi ID của bus theo file cấu hình
          const rec = rig.buses[b]!.received;
          const cast = rec.findIndex(isBroadcastOff);
          const sr = rec.slice(cast).find((r) => r.instruction === SYNC_READ && r.params[0] === 40);
          expect(
            [...sr!.params.slice(2)].sort((x, y) => x - y),
            b,
          ).toEqual(m1LiteBusIds(rig.layout)[b]);
        }
        expect(Object.values(torqueByName(rig)).every((v) => v === 0)).toBe(true);
        expect(rig.dev.liftState).toBe('unhomed');
        await expect(rig.dev.sendAction({ 'arm_left_gripper.pos': 10 })).rejects.toMatchObject({
          code: 'bus.halted',
        });
        rig.dev.resume();
        await rig.dev.sendAction({ 'arm_left_gripper.pos': 10 });
      });
    }

    it('ml3.vel_after: Goal_Velocity 0 cho bánh (đế mở) và lift ra dây sau mọi gói tắt torque, báo cáo trả trước khi gói đó xong', async () => {
      const rig = await makeRig({ layout: 'paired', lift: true, base: true });
      allOn(rig);
      for (const w of ['base_left_wheel', 'base_back_wheel', 'base_right_wheel', 'lift_axis']) {
        rig.servo(w).set('Goal_Velocity', 800);
      }
      const report = await rig.dev.emergencyTorqueOff();
      expect(report.confirmed).toBe(true);
      const left = rig.buses.left.received;
      const before = left.findIndex(isVelZero);
      // lúc báo cáo trả về, gói vận tốc chưa chắc đã ra: không có trên dây trước gói tắt torque nào
      const lastOff = left.map(isBroadcastOff).lastIndexOf(true);
      expect(before === -1 || before > lastOff).toBe(true);
      expect(await rig.dev.velocityStop).toBe(true);
      const v = left.findIndex(isVelZero);
      expect(v).toBeGreaterThan(lastOff);
      // mọi gói đọc lại Torque_Enable của lượt khẩn cũng đi trước
      const lastVerify = left
        .map((r) => r.params[0] === 40 && r.instruction !== WRITE)
        .lastIndexOf(true);
      expect(v).toBeGreaterThan(lastVerify);
      for (const w of ['base_left_wheel', 'base_back_wheel', 'base_right_wheel', 'lift_axis']) {
        expect(rig.servo(w).get('Goal_Velocity'), w).toBe(0);
      }
      // bus phải không có bánh: không có gói vận tốc
      expect(rig.buses.right.received.some(isVelZero)).toBe(false);
    });

    it('ml3.vel_locked: lift khoá, đế mở → gói vận tốc chỉ cho ba bánh, không chạm lift', async () => {
      const rig = await makeRig({ base: true });
      await rig.dev.emergencyTorqueOff();
      await rig.dev.velocityStop;
      const pkt = rig.buses.left.received.find(isVelZero)!;
      const ids: number[] = [];
      for (let i = 2; i < pkt.params.length; i += 3) ids.push(pkt.params[i]!);
      expect(ids).toEqual([8, 9, 10]);
    });

    it('ml3.vel_none: đế và lift khoá → không gói vận tốc nào (bánh chỉ nhận gói quảng bá tắt torque)', async () => {
      const rig = await makeRig();
      await rig.dev.emergencyTorqueOff();
      expect(await rig.dev.velocityStop).toBe(false);
      for (const b of rig.layout.buses) expect(rig.buses[b]!.received.some(isVelZero)).toBe(false);
    });

    for (const name of LAYOUTS) {
      it(`ml3.busy.${name}: dừng khẩn khi bus trái đang giữ một SYNC_READ (có va gói) → cả hai bus tắt ≤ 400 ms`, async () => {
        const rig = await makeRig({ layout: name, lift: true });
        allOn(rig);
        for (const b of Object.values(rig.buses))
          (b as unknown as { collisions: boolean }).collisions = true;
        const reading = rig.dev
          .readServoRaw('Present_Position', ['arm_left_gripper'])
          .catch((e: unknown) => e);
        for (let i = 0; i < 1000; i++) {
          if (rig.buses.left.received.some((r) => r.instruction === SYNC_READ)) break;
          await Promise.resolve();
        }
        const t0 = rig.clock.now();
        const report = await rig.dev.emergencyTorqueOff();
        expect(rig.clock.now() - t0).toBeLessThanOrEqual(400);
        expect(report.confirmed).toBe(true);
        expect(Object.values(torqueByName(rig)).every((v) => v === 0)).toBe(true);
        const r = await reading;
        if (r instanceof Error) expect(r).toMatchObject({ code: 'bus.halted' });
      });
    }

    it('ml3.hung: bus trái treo (nuốt mọi gói) giữa một lệnh đang chờ → đồng hồ thật ≤ 400 ms, bus phải tắt đủ, báo cáo nêu đúng servo bus trái', async () => {
      let hung = false;
      const rig = await makeRig({
        layout: 'paired',
        lift: true,
        real: true,
        dropRequest: { left: () => hung },
      });
      allOn(rig);
      hung = true;
      const pending = rig.dev
        .readServoRaw('Present_Position', ['arm_left_gripper'])
        .catch((e: unknown) => e);
      await new Promise((r) => setTimeout(r, 5));
      const t0 = performance.now();
      const report = await rig.dev.emergencyTorqueOff();
      expect(performance.now() - t0).toBeLessThanOrEqual(400);
      expect(report.sent).toBe(true);
      expect(report.confirmed).toBe(false);
      const leftNames = rig.phys.filter((s) => s.bus === 'left').map((s) => s.name);
      expect([...report.unconfirmed].sort()).toEqual([...leftNames].sort());
      for (const s of rig.phys.filter((x) => x.bus === 'right')) {
        expect(rig.servo(s.name).getRaw('Torque_Enable'), s.name).toBe(0);
      }
      expect(rig.buses.left.received.filter(isBroadcastOff).length).toBeGreaterThanOrEqual(1);
      expect(await pending).toMatchObject({ code: 'bus.halted' });
    });
  });

  describe('ML.3 mất nguồn servo giữa phiên', () => {
    for (const name of LAYOUTS) {
      it(`ml3.power_silent.${name}: servo tay đơn im lặng hai lần đọc liền → tắt torque mọi servo, chốt hal.motor_missing; lệnh và bật torque bị từ chối tới clearFault`, async () => {
        const rig = await makeRig({ layout: name });
        const { dev } = rig;
        await dev.setTorque(true);
        await dev.readState();
        // giả: servo wrist_flex (ID 4) mất nguồn, không trả lời nữa
        const s4 = rig.buses.left.servos.findIndex((v) => v.id === 4);
        const removed = rig.buses.left.servos.splice(s4, 1);
        await expect(dev.readState()).rejects.toMatchObject({
          code: 'hal.motor_missing',
          detail: { reason: 'power_silent' },
        });
        // SYNC_READ dừng ở servo im lặng đầu tiên: các servo sau nó trong gói cũng bị nêu
        expect(dev.fault).toMatchObject({ code: 'hal.motor_missing' });
        expect(dev.fault!.servos[0]).toBe('arm_left_wrist_flex');
        // servo còn sống đã tắt torque
        for (const s of rig.phys.filter(
          (x) => x.name !== 'arm_left_wrist_flex' && x.bus === 'right',
        )) {
          expect(rig.servo(s.name).getRaw('Torque_Enable'), s.name).toBe(0);
        }
        await expect(dev.sendAction({ 'arm_left_gripper.pos': 10 })).rejects.toMatchObject({
          code: 'hal.motor_missing',
        });
        await expect(dev.setTorque(true)).rejects.toMatchObject({ code: 'hal.motor_missing' });
        // nguồn có lại: gỡ chốt, bật lại được
        rig.buses.left.servos.splice(s4, 0, ...removed);
        dev.resume();
        dev.clearFault();
        await dev.setTorque(true);
        expect(rig.servo('arm_left_wrist_flex').getRaw('Torque_Enable')).toBe(1);
      });

      it(`ml3.power_cycle.${name}: servo mất nguồn rồi có lại (torque tự tắt) → trong ${15} lần đọc chốt hal.torque_enable_failed, tắt mọi servo, lift về chưa về gốc`, async () => {
        const rig = await makeRig({ layout: name, lift: true });
        const { dev } = rig;
        await dev.setTorque(true);
        await dev.homeLift();
        expect(dev.liftState).toBe('homed');
        rig.buses.right.powerCycle();
        let err: unknown = null;
        for (let i = 0; i < 15 && err === null; i++) {
          rig.clock.advance(33);
          err = await dev.readState().then(
            () => null,
            (e: unknown) => e,
          );
        }
        expect(err).toMatchObject({
          code: 'hal.torque_enable_failed',
          detail: { reason: 'power_cycle' },
        });
        expect(dev.fault!.servos).toContain('arm_right_shoulder_pan');
        expect(dev.liftState).toBe('unhomed');
        expect(Object.values(torqueByName(rig)).every((v) => v === 0)).toBe(true);
        await expect(dev.sendAction({})).rejects.toMatchObject({
          code: 'hal.torque_enable_failed',
        });
      });
    }
  });

  describe('cặp ghép đôi (paired)', () => {
    it('pair.cycles: B lệch quá 3° ba lần đọc liền → tắt torque cả cặp (A và B), chốt hal.pair_mismatch; cặp khác vẫn giữ lực', async () => {
      const rig = await makeRig({ layout: 'paired' });
      const { dev } = rig;
      await dev.setTorque(true);
      const b = rig.servo('arm_left_elbow_flex_b');
      b.stalled = true;
      b.setActual(2048 + 60, rig.clock.now()); // ≈ 5,3°
      await dev.readState();
      await dev.readState();
      await expect(dev.readState()).rejects.toMatchObject({
        code: 'hal.pair_mismatch',
        detail: { joint: 'arm_left_elbow_flex', reason: 'position' },
      });
      expect(rig.servo('arm_left_elbow_flex').getRaw('Torque_Enable')).toBe(0);
      expect(b.getRaw('Torque_Enable')).toBe(0);
      expect(rig.servo('arm_left_shoulder_lift').getRaw('Torque_Enable')).toBe(1);
      expect(rig.servo('arm_right_elbow_flex_b').getRaw('Torque_Enable')).toBe(1);
      expect(dev.fault).toMatchObject({ confirmed: true, joints: ['arm_left_elbow_flex'] });
      await expect(dev.sendAction({ 'arm_left_gripper.pos': 10 })).rejects.toMatchObject({
        code: 'hal.pair_mismatch',
      });
      // clearFault chỉ xoá chốt: bật torque đo lại cặp, còn lệch thì ném lại, không bật servo nào
      dev.clearFault();
      await expect(dev.setTorque(true)).rejects.toMatchObject({ code: 'hal.pair_mismatch' });
      expect(rig.servo('arm_left_gripper').getRaw('Torque_Enable')).toBe(1); // vẫn giữ từ lần bật trước
      b.stalled = false;
      b.setActual(2048, rig.clock.now());
      dev.clearFault();
      await dev.setTorque(true);
      expect(b.getRaw('Torque_Enable')).toBe(1);
    });

    it('pair.lift: lỗi cặp khi lift đang chạy → lift Goal_Velocity 0, tắt torque, về chưa về gốc', async () => {
      const rig = await makeRig({ layout: 'paired', lift: true });
      const { dev } = rig;
      await dev.setTorque(true);
      await dev.homeLift();
      expect(dev.liftState).toBe('homed');
      rig.clock.advance(33);
      await dev.readState();
      await dev.sendAction({ 'lift_axis.height_mm': 40 });
      expect(rig.servo('lift_axis').getRaw('Goal_Velocity')).not.toBe(0);
      const b = rig.servo('arm_left_elbow_flex_b');
      b.stalled = true;
      b.setActual(2048 + 60, rig.clock.now());
      let err: unknown = null;
      for (let i = 0; i < 5 && err === null; i++) {
        rig.clock.advance(33);
        err = await dev.readState().then(
          () => null,
          (e: unknown) => e,
        );
      }
      expect(err).toMatchObject({ code: 'hal.pair_mismatch' });
      expect(dev.fault).toMatchObject({ confirmed: true });
      expect(rig.servo('lift_axis').getRaw('Goal_Velocity')).toBe(0);
      expect(rig.servo('lift_axis').getRaw('Torque_Enable')).toBe(0);
      expect(dev.liftState).toBe('unhomed');
    });

    it('pair.load: chênh tải quá ngưỡng ba lần liền → chốt lý do load; một lần tốt thì bộ đếm về 0', async () => {
      const rig = await makeRig({ layout: 'paired' });
      const { dev } = rig;
      await dev.setTorque(true);
      const a = rig.servo('arm_right_shoulder_lift');
      const b = rig.servo('arm_right_shoulder_lift_b');
      const setLoad = (la: number, lb: number) => {
        a.set('Present_Load', la);
        b.set('Present_Load', lb);
      };
      // B lắp đối xứng (sign −1): tải B = −tải A là cân
      setLoad(400, -400);
      await dev.readState();
      expect(dev.pairLoadRatio['arm_right_shoulder_lift']).toBe(0);
      setLoad(400, -100);
      await dev.readState();
      await dev.readState();
      setLoad(400, -400);
      await dev.readState();
      setLoad(400, -100);
      await dev.readState();
      await dev.readState();
      await expect(dev.readState()).rejects.toMatchObject({
        code: 'hal.pair_mismatch',
        detail: { reason: 'load', joint: 'arm_right_shoulder_lift' },
      });
    });

    it('pair.threshold_from_file: ngưỡng lấy từ file cấu hình (faultCycles 1 → chốt ngay lần đầu)', async () => {
      const raw = structuredClone(pairedLayout) as {
        pairMonitor: Record<string, number>;
      };
      raw.pairMonitor['faultCycles'] = 1;
      const rig = await makeRig({ layout: raw });
      await rig.dev.setTorque(true);
      const b = rig.servo('arm_left_shoulder_lift_b');
      b.stalled = true;
      b.setActual(2048 + 60, rig.clock.now());
      await expect(rig.dev.readState()).rejects.toMatchObject({ code: 'hal.pair_mismatch' });
    });

    it('pair.silent: servo B im lặng → chốt cặp lý do silent (không phải mất nguồn tay đơn)', async () => {
      const rig = await makeRig({ layout: 'paired' });
      await rig.dev.setTorque(true);
      const i = rig.buses.right.servos.findIndex((v) => v.id === 13);
      rig.buses.right.servos.splice(i, 1);
      await expect(rig.dev.readState()).rejects.toMatchObject({
        code: 'hal.pair_mismatch',
        detail: { reason: 'silent', joint: 'arm_right_elbow_flex' },
      });
      expect(rig.servo('arm_right_elbow_flex').getRaw('Torque_Enable')).toBe(0);
    });

    it('pair.enable_check: bật torque khi cặp đang lệch → hal.pair_mismatch, không servo nào bật', async () => {
      const rig = await makeRig({ layout: 'paired' });
      rig.servo('arm_left_shoulder_lift_b').setActual(2048 - 80, rig.clock.now());
      await expect(rig.dev.setTorque(true)).rejects.toMatchObject({ code: 'hal.pair_mismatch' });
      expect(await rig.dev.readTorque()).toBe(false);
    });

    it('pair.single_no_pairs: cấu hình single không đọc Present_Load, không có cặp', async () => {
      const rig = await makeRig();
      await rig.dev.setTorque(true);
      const mark = rig.buses.left.received.length;
      await rig.dev.readState();
      expect(rig.buses.left.received.slice(mark).some((r) => r.params[0] === 60)).toBe(false);
      expect(rig.dev.pairDiffDeg).toEqual({});
    });
  });
}

// ---------- ML.5 ----------

{
  const SYNC_READ = 0x82;
  const LEAD = 131;
  const LIFT_ID = 11;

  /** Gói chạm lift (ID 11 trên bus trái), kể cả trong SYNC_*. */
  function liftPackets(rig: Rig, from = 0) {
    return rig.buses.left.received.slice(from).filter((r) => {
      if (r.id === LIFT_ID) return true;
      if (r.instruction === 0x82) return [...r.params.slice(2)].includes(LIFT_ID);
      if (r.instruction === 0x83) {
        const len = r.params[1]!;
        for (let i = 2; i < r.params.length; i += len + 1) if (r.params[i] === LIFT_ID) return true;
      }
      return false;
    });
  }

  async function homed(o: Parameters<typeof makeRig>[0] = {}) {
    const rig = await makeRig({ lift: true, ...o });
    await rig.dev.setTorque(true);
    await rig.dev.homeLift();
    return { rig, absAtHome: rig.liftSim().abs };
  }

  const mmOf = (rig: Rig, absAtHome: number) => ((rig.liftSim().abs - absAtHome) * LEAD) / 4096;

  describe('LiftCounter (thuần)', () => {
    it('lift.counter.wrap: gỡ vòng tiến và lùi qua 4095↔0', () => {
      const c = new LiftCounter(2, 10);
      c.reset(4000, 0);
      expect(c.update(100, 33)).toEqual({ ok: true, count: 4196 });
      expect(c.update(4000, 66)).toEqual({ ok: true, count: 4000 });
      expect(c.update(3900, 99)).toEqual({ ok: true, count: 3900 });
    });

    it('lift.counter.missed: lỡ 1 và 2 gói liên tiếp thì vẫn đếm đúng; lỡ 3 → missed; đọc tốt đặt lại bộ đếm lỡ', () => {
      const c = new LiftCounter(2, 3);
      c.reset(0, 0);
      expect(c.miss().ok).toBe(true);
      expect(c.update(150, 66)).toEqual({ ok: true, count: 150 });
      expect(c.miss().ok).toBe(true);
      expect(c.miss().ok).toBe(true);
      expect(c.update(4095, 165)).toEqual({ ok: true, count: -1 });
      c.miss();
      c.miss();
      expect(c.miss()).toEqual({ ok: false, reason: 'missed' });
      expect(c.tracking).toBe(false);
      expect(c.update(0, 200)).toEqual({ ok: false, reason: 'gap' });
    });

    it('lift.counter.gap_jump: cách quãng đủ để quay nửa vòng → gap; bước lớn hơn tốc độ cho phép → jump; không đoán', () => {
      const c = new LiftCounter(2, 3);
      c.reset(0, 0);
      expect(c.update(0, c.maxGapMs + 1)).toEqual({ ok: false, reason: 'gap' });
      c.reset(0, 0);
      expect(c.update(1000, 33)).toEqual({ ok: false, reason: 'jump' });
    });

    it('lift.clamp: đích ngoài giới hạn mm bị kẹp (limit); vượt độ cao đọc quá maxLead bị kẹp (lead)', () => {
      expect(clampLiftTarget(TEST_LIFT_CAPS, 700, 480)).toMatchObject({
        sentMm: 500,
        clampedBy: 'limit',
      });
      expect(clampLiftTarget(TEST_LIFT_CAPS, -5, 10)).toMatchObject({
        sentMm: 0,
        clampedBy: 'limit',
      });
      expect(clampLiftTarget(TEST_LIFT_CAPS, 300, 100)).toMatchObject({
        sentMm: 150,
        clampedBy: 'lead',
      });
      expect(clampLiftTarget(TEST_LIFT_CAPS, 20, 100)).toMatchObject({
        sentMm: 50,
        clampedBy: 'lead',
      });
      expect(clampLiftTarget(TEST_LIFT_CAPS, 120, 100)).toMatchObject({
        sentMm: 120,
        clampedBy: null,
      });
      expect(liftVelocityRaw(-0.0001, LEAD, 1)).toBe(0);
      expect(liftVelocityRaw(100, LEAD, -1)).toBe(-3127);
    });
  });

  describe('ML.5 lift', () => {
    for (const layout of ['single', 'paired'] as const) {
      it(`ml5.read.slow_bus.${layout}: bus chậm như worker trình duyệt (chờ ≥ 4 ms), lift đã về gốc, bánh bật: mọi readState, kể cả lần kiểm Torque_Enable, trong hạn nóng`, async () => {
        const rig = await makeRig({ layout, lift: true, base: true, minSleepMs: 4 });
        await rig.dev.configure();
        await rig.dev.setTorque(true);
        await rig.dev.homeLift();
        const hot = rig.plugin.capabilities.hotIoTimeoutMs;
        const took: number[] = [];
        // đủ lần để gặp lần đọc thêm Torque_Enable (mỗi 15 lần)
        for (let i = 0; i < 2 * M1_LITE_TORQUE_CHECK_EVERY; i++) {
          const t0 = rig.clock.now();
          const s = await rig.dev.readState();
          took.push(rig.clock.now() - t0);
          expect(s['lift_axis.height_mm']).not.toBeNaN();
        }
        expect(Math.max(...took)).toBeLessThanOrEqual(hot);
      });
    }

    it('ml5.locked: plugin không khai lift → khoá; lệnh lift bị bỏ, homeLift từ chối, không gói nào tới lift ngoài tắt torque', async () => {
      const rig = await makeRig();
      const mark = rig.buses.left.received.length;
      await rig.dev.configure();
      await rig.dev.sendAction({ 'lift_axis.height_mm': 100 });
      expect(rig.dev.lastRejected()).toEqual(['lift_axis.height_mm']);
      await expect(rig.dev.homeLift()).rejects.toMatchObject({ code: 'hal.lift_not_homed' });
      expect(rig.dev.liftState).toBe('locked');
      expect(liftPackets(rig, mark)).toEqual([]);
    });

    it('ml5.not_homed: lệnh lift khi chưa về gốc → hal.lift_not_homed, không gói nào ra dây (kể cả lệnh tay đi kèm); configure không ghi gì lên lift', async () => {
      const rig = await makeRig({ lift: true, layout: 'paired' });
      const m0 = rig.buses.left.received.length;
      await rig.dev.configure();
      expect(liftPackets(rig, m0)).toEqual([]);
      const marks = Object.values(rig.buses).map((b) => b.received.length);
      await expect(
        rig.dev.sendAction({ 'arm_left_gripper.pos': 20, 'lift_axis.height_mm': 100 }),
      ).rejects.toMatchObject({ code: 'hal.lift_not_homed' });
      expect(Object.values(rig.buses).map((b) => b.received.length)).toEqual(marks);
      const s = await rig.dev.readState();
      // lift mở mà chưa về gốc: NaN (khác lift khoá = 0); runtime chặn ghi và policy bằng hal.lift_not_homed
      expect(Number.isNaN(s['lift_axis.height_mm'])).toBe(true);
      expect(rig.dev.commandBounds()['lift_axis.height_mm']).toEqual({ min: 0, max: 500 });
    });

    it('ml5.home: về gốc bằng công tắc → chế độ vận tốc (EEPROM), Torque_Limit, torque bật; độ cao 0 tại công tắc; đọc theo sau đúng', async () => {
      const { rig, absAtHome } = await homed();
      const lift = rig.liftSim();
      expect(rig.dev.liftState).toBe('homed');
      expect(lift.pressed).toBe(true);
      expect([
        lift.getRaw('Operating_Mode'),
        lift.getRaw('Torque_Limit'),
        lift.getRaw('Torque_Enable'),
      ]).toEqual([1, 600, 1]);
      expect(lift.get('Goal_Velocity')).toBe(0);
      expect(lift.flash[33]).toBe(1);
      const s = await rig.dev.readState();
      expect(Math.abs(s['lift_axis.height_mm']! - mmOf(rig, absAtHome))).toBeLessThan(0.2);
      expect(Math.abs(s['lift_axis.height_mm']!)).toBeLessThan(1);
    });

    it('ml5.home_backoff: công tắc đang ấn lúc bắt đầu → nhích lên tới khi nhả rồi hạ lại tới công tắc', async () => {
      const rig = await makeRig({ lift: true, liftAbs: -100 });
      expect(rig.liftSim().pressed).toBe(true);
      await rig.dev.homeLift();
      expect(rig.dev.liftState).toBe('homed');
      const vels = rig.buses.left.received
        .filter((r) => r.id === LIFT_ID && r.instruction === 0x03 && r.params[0] === 46)
        .map((r) => r.params[1]! | (r.params[2]! << 8));
      // 0, lên (dương), xuống (bit dấu 15), 0
      expect(vels[0]).toBe(0);
      expect(vels[1]! & 0x8000).toBe(0);
      expect(vels[1]).toBeGreaterThan(0);
      expect(vels[2]! & 0x8000).toBe(0x8000);
      expect(vels[vels.length - 1]).toBe(0);
    });

    it('ml5.home_timeout: quá homingTimeoutMs → hal.lift_homing_timeout (timeout), tắt torque lift, chưa về gốc', async () => {
      const rig = await makeRig({
        lift: { caps: { ...TEST_LIFT_CAPS, homingTimeoutMs: 2000 } },
        liftAbs: 20 * 4096,
      });
      const t0 = rig.clock.now();
      await expect(rig.dev.homeLift()).rejects.toMatchObject({
        code: 'hal.lift_homing_timeout',
        detail: { reason: 'timeout' },
      });
      expect(rig.clock.now() - t0).toBeLessThan(2100);
      expect(rig.liftSim().getRaw('Torque_Enable')).toBe(0);
      expect(rig.liftSim().get('Goal_Velocity')).toBe(0);
      expect(rig.dev.liftState).toBe('unhomed');
    });

    it('ml5.home_stall: lift kẹt lúc về gốc → hal.lift_homing_timeout (stall) trước hạn, tắt torque lift', async () => {
      const rig = await makeRig({ lift: true });
      rig.liftSim().stalled = true;
      const t0 = rig.clock.now();
      await expect(rig.dev.homeLift()).rejects.toMatchObject({
        code: 'hal.lift_homing_timeout',
        detail: { reason: 'stall' },
      });
      expect(rig.clock.now() - t0).toBeLessThan(1000);
      expect(rig.liftSim().getRaw('Torque_Enable')).toBe(0);
      expect(rig.dev.liftState).toBe('unhomed');
    });

    it('ml5.home_estop: dừng khẩn giữa lúc về gốc → về gốc dừng, lift chưa về gốc, torque tắt', async () => {
      const rig = await makeRig({ lift: true });
      let n = 0;
      const estop: { p: Promise<unknown> | null } = { p: null };
      const sim = rig.liftSim;
      (
        rig.dev as unknown as { liftOpts: { homeSwitch: () => Promise<boolean> } }
      ).liftOpts.homeSwitch = () => {
        if (++n === 5) estop.p = rig.dev.emergencyTorqueOff();
        return Promise.resolve(sim().pressed);
      };
      await expect(rig.dev.homeLift()).rejects.toBeDefined();
      await estop.p;
      expect(rig.dev.liftState).toBe('unhomed');
      expect(rig.liftSim().getRaw('Torque_Enable')).toBe(0);
    });

    it('ml5.move: đích vượt giới hạn và vượt độ cao đọc bị kẹp; vòng P đưa lift tới đích', async () => {
      const { rig, absAtHome } = await homed();
      const { dev, clock } = rig;
      await dev.readState();
      await dev.sendAction({ 'lift_axis.height_mm': 900 });
      expect(dev.lastLiftClamp).toMatchObject({ targetMm: 900, sentMm: 50, clampedBy: 'lead' });
      expect(dev.lastClamped()).toEqual(['lift_axis.height_mm']);
      expect(rig.liftSim().get('Goal_Velocity')).toBe(3127);
      for (let i = 0; i < 90; i++) {
        clock.advance(33);
        const s = await dev.readState();
        await dev.sendAction({
          'lift_axis.height_mm': Math.min(120, s['lift_axis.height_mm']! + 40),
        });
      }
      const h = (await dev.readState())['lift_axis.height_mm']!;
      expect(h).toBeCloseTo(120, 0);
      expect(Math.abs(h - mmOf(rig, absAtHome))).toBeLessThan(0.2);
      await dev.sendAction({ 'lift_axis.height_mm': -20 });
      expect(dev.lastLiftClamp).toMatchObject({ clampedBy: 'lead' });
      expect(dev.lastLiftClamp!.sentMm).toBeCloseTo(h - 50, 6);
    });

    it('ml5.missed: lỡ 1 rồi 2 gói đọc lift liên tiếp khi đang chạy → độ cao vẫn đúng; lỡ 3 → hal.lift_not_homed, tắt lift', async () => {
      let drop = 0;
      const { rig, absAtHome } = await homed({
        dropRequest: {
          left: (r) => {
            if (
              drop > 0 &&
              r.instruction === SYNC_READ &&
              r.params[0] === 56 &&
              r.params.slice(2).includes(LIFT_ID)
            ) {
              drop--;
              return true;
            }
            return false;
          },
        },
      });
      const { dev, clock } = rig;
      const tick = async () => {
        clock.advance(33);
        const s = await dev.readState();
        await dev.sendAction({ 'lift_axis.height_mm': s['lift_axis.height_mm']! + 40 });
        return s['lift_axis.height_mm']!;
      };
      await tick();
      await tick();
      for (const n of [1, 2]) {
        drop = n;
        for (let i = 0; i < n; i++) await tick();
        expect(drop, `đã lỡ ${n}`).toBe(0);
        clock.advance(33);
        const s = await dev.readState();
        expect(Math.abs(s['lift_axis.height_mm']! - mmOf(rig, absAtHome)), `lỡ ${n}`).toBeLessThan(
          0.2,
        );
        expect(dev.liftState).toBe('homed');
      }
      drop = 3;
      await tick();
      await tick();
      clock.advance(33);
      await expect(dev.readState()).rejects.toMatchObject({
        code: 'hal.lift_not_homed',
        detail: { reason: 'missed' },
      });
      expect(dev.liftState).toBe('unhomed');
      expect(rig.liftSim().getRaw('Torque_Enable')).toBe(0);
      await expect(dev.sendAction({ 'lift_axis.height_mm': 10 })).rejects.toMatchObject({
        code: 'hal.lift_not_homed',
      });
    });

    it('ml5.gap: không đọc lift quá lâu (có thể đã quay quá nửa vòng) → fault gap, không đoán', async () => {
      const { rig } = await homed();
      rig.clock.advance(5000);
      await expect(rig.dev.readState()).rejects.toMatchObject({
        code: 'hal.lift_not_homed',
        detail: { reason: 'gap' },
      });
      expect(rig.dev.liftState).toBe('unhomed');
    });

    it('ml5.stale: số đọc lift cũ lúc gửi lệnh → lệnh lift bị bỏ, gửi vận tốc 0', async () => {
      const { rig } = await homed();
      await rig.dev.readState();
      rig.clock.advance(1000);
      await rig.dev.sendAction({ 'lift_axis.height_mm': 30 });
      expect(rig.dev.lastRejected()).toEqual(['lift_axis.height_mm']);
      expect(rig.liftSim().get('Goal_Velocity')).toBe(0);
    });

    it('ml5.lift_homed: liftHomed() (C4) theo trạng thái: khoá/chưa về gốc false, về gốc true, mất dấu false; runtime nhận plugin có lift', async () => {
      const locked = await makeRig();
      expect(locked.dev.liftHomed()).toBe(false);
      const rig = await makeRig({ lift: true });
      expect(rig.dev.liftHomed()).toBe(false);
      expect(typeof rig.dev.homeLift).toBe('function');
      await rig.dev.homeLift();
      expect(rig.dev.liftHomed()).toBe(true);
      rig.clock.advance(5000);
      await expect(rig.dev.readState()).rejects.toMatchObject({ code: 'hal.lift_not_homed' });
      expect(rig.dev.liftHomed()).toBe(false);
    });

    it('ml5.unhome: sau dừng khẩn, tắt torque, ngắt rồi kết nối lại → chưa về gốc', async () => {
      const a = await homed();
      await a.rig.dev.emergencyTorqueOff();
      expect(a.rig.dev.liftState).toBe('unhomed');
      const b = await homed();
      await b.rig.dev.setTorque(false);
      expect(b.rig.dev.liftState).toBe('unhomed');
      const c = await homed();
      await c.rig.dev.disconnect();
      expect(c.rig.dev.liftState).toBe('unhomed');
      for (const t of Object.values(c.rig.transports)) await t.open({ baudRate: 1_000_000 });
      const again = (await c.rig.plugin.connect({
        transports: c.rig.transports,
      })) as typeof c.rig.dev;
      expect(again.liftState).toBe('unhomed');
      expect(again.liftHomed()).toBe(false);
      await expect(again.sendAction({ 'lift_axis.height_mm': 10 })).rejects.toMatchObject({
        code: 'hal.not_calibrated',
      });
    });
  });
}
