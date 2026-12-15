// SPDX-License-Identifier: Apache-2.0
// TM.10 (PLAN 3.15, lane m1-runtime bước b): `createControlRuntime` với plugin thật `faibot_m1` của @faibotic/hal trên
// `VirtualM1` v0.5 của @faibotic/sim, qua đường thật runtime ↔ HAL ↔ StsBus ↔ FakeSerialTransport ↔ ba bus ảo (left,
// right, base; 18 ID), đồng hồ ảo. Leader là SO-101 ảo (`BasicRig`) qua plugin SO-101 thật. Chuỗi: kết nối → calibrate
// 3 bước (hoặc useDeviceCalibration) → teleop 60 s ở 30 Hz → dừng khẩn; lỗi giả theo loại tay. M1 v0.5 không ghép đôi:
// lỗi `pair_mismatch` bị từ chối.
import type {
  ArmPlugin,
  ArmRole,
  ContractError,
  JointMap,
  RuntimeEvents,
} from '@faibotic/contracts';
import {
  createM1Plugin,
  createSo101Plugin,
  M1_AUX_SERVOS,
  M1_JOINTS,
  M1_PA_PAIRS,
  M1_PAIRS,
  M1_SERVOS,
  m1JointSpecs,
  m1Servos,
} from '@faibotic/hal';
import {
  M1_SIM_PA_PAIRS,
  M1_SIM_PAIRS,
  M1_SIM_SERVOS,
  M1_SIM_WHEELS,
  m1SimServos,
  type VirtualM1,
} from '@faibotic/sim';
import { describe, expect, it } from 'vitest';
import { VirtualClock, toContractError } from '../src/index.ts';
import { FakeArm, FakeProcedure, fakePlugin } from './fakes.ts';
import {
  BasicRig,
  DEVICE_SIM_FAULTS,
  M1_GRIPPER_SWEEP_MS,
  M1_SIM_FAULTS,
  SIM_FAULTS,
  createControlRuntime,
  m1SimCalibration,
  simClockOf,
} from '../src/worker/index.ts';

const P = 1000 / 30;
const TORQUE_ENABLE = 40;
const GOAL = 42;
const LOCK = 55;
const SO = ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'];
const ARM = ['pan', 'shoulder', 'elbow', 'wrist_flex', 'wrist_roll', 'gripper'];
const ALL20 = M1_SERVOS.map((s) => s.name); // 18 servo của P-L (tên giữ từ bản 20 servo)
const NOT_DRIVEN = ['lift', ...M1_SIM_WHEELS];
/** Yaw cổ tay không có trong bảng ghép SO-101 -> M1 (leader 6 khớp): không nhận Goal mỗi tick. */
const UNMAPPED = ['left_wrist_yaw', 'right_wrist_yaw'];

/** Một leader SO-101 lái cùng khớp của hai tay M1 (12 khớp; yaw cổ tay và lift không có trong bảng). */
const SYM_MAP: JointMap = {
  leaderType: 'so101_leader',
  followerType: 'faibot_m1',
  rules: SO.flatMap((m, i) => [
    { leader: m, follower: `left_${ARM[i]!}`, scale: 1, offset: 0 },
    { leader: m, follower: `right_${ARM[i]!}`, scale: m === 'gripper' ? 1 : -1, offset: 0 },
  ]),
};

type Log = { [K in keyof RuntimeEvents]: { t: number; payload: RuntimeEvents[K] }[] };

interface Opts {
  readonly tap?: boolean;
}

function setup(o: Opts = {}) {
  const clock = new VirtualClock();
  const sim = simClockOf(clock);
  const rig = new BasicRig({
    clock: { now: () => clock.now(), sleep: (ms) => clock.sleepUntil(clock.now() + ms) },
  });
  /** Thời điểm `readState` của M1 ném lỗi thiết bị (đo độ trễ tới `fault`). */
  const deviceThrows: { t: number; code: string }[] = [];
  const m1Plugin = createM1Plugin({ clock: sim });
  const tapped: ArmPlugin = {
    ...m1Plugin,
    connect: async (ctx) => {
      const dev = await m1Plugin.connect(ctx);
      if (o.tap !== false) {
        const read = dev.readState.bind(dev);
        dev.readState = async () => {
          try {
            return await read();
          } catch (e) {
            deviceThrows.push({ t: clock.now(), code: toContractError(e).code });
            throw e;
          }
        };
      }
      return dev;
    },
  };
  const events: Log = {
    'runtime.state': [],
    'runtime.tick': [],
    'runtime.joints': [],
    'runtime.error': [],
    'runtime.calibration.range': [],
    'runtime.record': [],
    'runtime.servo': [],
  };
  const rt = createControlRuntime({
    clock,
    rig,
    plugins: {
      so101_leader: createSo101Plugin('leader', { clock: sim }),
      so101_follower: createSo101Plugin('follower', { clock: sim }),
      faibot_m1: tapped,
    },
    emit: (e, payload) =>
      (events[e] as { t: number; payload: unknown }[]).push({ t: clock.now(), payload }),
  });
  const m1: VirtualM1 = rig.m1('follower');
  return { clock, rig, rt, m1, events, deviceThrows };
}

type S = ReturnType<typeof setup>;

const fake = { main: { kind: 'fake' as const } };
/** Ba bus ảo của M1 v0.5. */
const fakeM1 = {
  left: { kind: 'fake' as const },
  right: { kind: 'fake' as const },
  base: { kind: 'fake' as const },
};

async function err(p: Promise<unknown>, clock: VirtualClock): Promise<ContractError> {
  try {
    await clock.drive(p);
  } catch (e) {
    return toContractError(e);
  }
  throw new Error('không ném');
}

async function connectLeader(s: S): Promise<void> {
  await s.clock.drive(s.rt.connect({ role: 'leader', type: 'so101_leader', buses: fake }));
  await s.clock.drive(s.rt.simPresetCalibration('leader'));
}

async function connectM1(s: S): Promise<void> {
  await s.clock.drive(s.rt.connect({ role: 'follower', type: 'faibot_m1', buses: fakeM1 }));
}

/** Kết nối hai tay; M1 dùng file đúng của tay ảo (như người dùng mở file đã lưu). */
async function ready(s: S): Promise<void> {
  await connectLeader(s);
  await connectM1(s);
  await s.clock.drive(s.rt.simPresetCalibration('follower'));
}

/** Mọi gói ghi tới servo từ mốc `t0` (WRITE, REG_WRITE, SYNC_WRITE, kể cả quảng bá). */
const writesSince = (m1: VirtualM1, name: string, t0: number) =>
  m1.writesTo(name).filter((w) => w.atMs >= t0);
const torqueWrites = (m1: VirtualM1, name: string, t0: number, value: number) =>
  writesSince(m1, name, t0).filter(
    (w) => w.address === TORQUE_ENABLE && w.data.length >= 1 && w.data[0] === value,
  );
const torqueRaw = (m1: VirtualM1) =>
  Object.fromEntries(ALL20.map((n) => [n, m1.servo(n).getRaw('Torque_Enable')]));

describe('TM.10 worker: faibot_m1 đăng ký, kit ảo dựng VirtualM1', () => {
  it('TM.10.worker.register: connect faibot_m1 trên bus ảo → describeArm 15 khớp, 3 bánh xe, định dạng riêng', async () => {
    const s = setup();
    await connectM1(s);
    const d = (await s.rt.describeArm('follower'))!;
    expect(d.type).toBe('faibot_m1');
    expect(d.joints.map((j) => j.name)).toEqual(M1_JOINTS);
    expect(d.auxServos.map((x) => x.name)).toEqual(M1_SIM_WHEELS);
    expect(d.capabilities.calibrationFormat).toBe('faibot-m1-calibration/1');
    // kết nối không ghi gì; bus đúng là của M1 ảo (18 ID trên ba bus trả lời)
    expect(
      s.m1
        .servos()
        .map((x) => x.id)
        .sort((a, b) => a - b),
    ).toEqual(M1_SIM_SERVOS.map((x) => x.id).sort((a, b) => a - b));
    const diag = await s.clock.drive(s.rt.diagnose('follower'));
    expect(diag.filter((x) => x.level === 'error')).toHaveLength(0);
  });

  it('TM.10.worker.default_plugins: createControlRuntime mặc định có faibot_m1 (không truyền plugins)', async () => {
    const clock = new VirtualClock();
    const rt = createControlRuntime({ clock, emit: () => undefined });
    await clock.drive(rt.connect({ role: 'follower', type: 'faibot_m1', buses: fakeM1 }));
    expect((await rt.describeArm('follower'))!.type).toBe('faibot_m1');
    await clock.drive(rt.simPresetCalibration('follower'));
    expect(await rt.getDeviceCalibration('follower')).not.toBeNull();
  });

  it('TM.10.worker.webserial_blocked: faibot_m1 qua cổng WebSerial bị plugin chặn trước mọi gói (giới hạn chưa kiểm trên phần cứng thật)', async () => {
    const clock = new VirtualClock();
    let opened = 0;
    let written = 0;
    // ba cổng USB riêng như robot (BUS_L, BUS_R, BUS_B)
    const port = () => ({
      open: () => {
        opened++;
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
      readable: new ReadableStream<Uint8Array>(),
      writable: new WritableStream<Uint8Array>({
        write: (c) => {
          written += c.length;
        },
      }),
    });
    const ports = [port(), port(), port()];
    const rt = createControlRuntime({
      clock,
      emit: () => undefined,
      serial: { getPorts: () => Promise.resolve(ports as never[]) },
    });
    const e = await err(
      rt.connect({
        role: 'follower',
        type: 'faibot_m1',
        buses: {
          left: { kind: 'webserial', portIndex: 0 },
          right: { kind: 'webserial', portIndex: 1 },
          base: { kind: 'webserial', portIndex: 2 },
        },
      }),
      clock,
    );
    expect(e.code).toBe('hal.config_mismatch');
    expect(await rt.describeArm('follower')).toBeNull();
    expect(opened).toBeLessThanOrEqual(3);
    expect(written).toBe(0);
  });

  it('TM.10.worker.preset: simPresetCalibration của M1 = file faibot-m1-calibration/1 hợp lệ theo zero của tay ảo', async () => {
    const s = setup();
    await connectM1(s);
    await s.clock.drive(s.rt.simPresetCalibration('follower'));
    const doc = (await s.rt.getDeviceCalibration('follower'))!;
    expect(doc).toEqual(m1SimCalibration(s.m1.zeros));
    expect(doc.format).toBe('faibot-m1-calibration/1');
    // không ghi EEPROM: không gói ghi nào tới servo
    for (const n of ALL20) expect(s.m1.writesTo(n)).toHaveLength(0);
    expect((await s.rt.getArm('follower'))!.calibrated).toBe(true);
  });

  it('TM.10.worker.preset_zeros: tay ảo lắp lệch (zero khác 2048) → file theo đúng zero đó', () => {
    const zeros = { left_shoulder: 2100, left_wrist_yaw: 1990 };
    const doc = m1SimCalibration(zeros);
    expect(doc.servos['left_shoulder']!['zero']).toBe(2100);
    expect(doc.servos['left_wrist_yaw']!['zero']).toBe(1990);
    expect(doc.servos['left_wrist_yaw']!['sign']).toBe(1);
    expect(doc.servos['left_shoulder_b']).toBeUndefined();
    expect(doc.servos['left_pan']!['zero']).toBe(2048);
  });
});

describe('TM.10 chuỗi thật trên VirtualM1', () => {
  it('TM.10.calibrate: prepare → zero → gripper_range (tay ảo tự quét kẹp) → finishDeviceCalibration → dùng luôn', async () => {
    const s = setup();
    await connectM1(s);
    const steps = (await s.rt.listCalibrationSteps('follower')).map((x) => x.id);
    expect(steps).toEqual(['prepare', 'zero', 'gripper_range']);
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'prepare' }));
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'zero' }));
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'gripper_range' }));
    await s.clock.runFor(M1_GRIPPER_SWEEP_MS + 300);
    await s.clock.drive(s.rt.stopCalibrationRange('follower'));
    const doc = await s.clock.drive(s.rt.finishDeviceCalibration('follower'));
    expect(await s.rt.getState()).toBe('idle');
    expect(doc).toEqual(await s.rt.getDeviceCalibration('follower'));
    // zero đo được trùng zero lắp ráp của tay ảo (tư thế home)
    for (const [n, z] of Object.entries(s.m1.zeros)) {
      expect(Math.abs(doc.servos[n]!['zero']! - z)).toBeLessThanOrEqual(1);
    }
    // kẹp: mở ở 2900, đóng ở 2048 (quét đủ hai đầu)
    for (const g of ['left_gripper', 'right_gripper']) {
      expect(Math.abs(doc.servos[g]!['open']! - 2900)).toBeLessThanOrEqual(2);
      expect(Math.abs(doc.servos[g]!['closed']! - 2048)).toBeLessThanOrEqual(2);
    }
    // lift và bánh xe chỉ nhận lệnh tắt torque (Torque_Enable 0, Lock 0 như disable_torque của LeRobot)
    for (const n of NOT_DRIVEN) {
      expect(
        s.m1
          .writesTo(n)
          .filter((w) => !((w.address === TORQUE_ENABLE || w.address === LOCK) && w.data[0] === 0)),
      ).toHaveLength(0);
    }
  }, 30_000);

  it('TM.10.teleop60s: connect → calibrate → teleop 60 s 30 Hz: missedDeadlines 0, lift và 3 bánh 0 gói ghi, dừng khẩn tới đủ 20 servo', async () => {
    const s = setup();
    await connectLeader(s);
    await connectM1(s);
    // calibrate trên chính đường thật
    for (const id of ['prepare', 'zero', 'gripper_range']) {
      await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: id }));
    }
    await s.clock.runFor(M1_GRIPPER_SWEEP_MS + 300);
    await s.clock.drive(s.rt.stopCalibrationRange('follower'));
    await s.clock.drive(s.rt.finishDeviceCalibration('follower'));

    const q0 = s.m1.joints();
    await s.clock.drive(s.rt.startTeleop({ map: SYM_MAP, fps: 30 }));
    const t0 = s.clock.now();
    const tick0 = s.events['runtime.tick'].length;
    await s.clock.runFor(60_000);
    const t1 = s.clock.now();
    expect(await s.rt.getState()).toBe('teleop');
    const ticks = s.events['runtime.tick'].slice(tick0).map((e) => e.payload);
    expect(ticks.length).toBeGreaterThanOrEqual(59);
    let missed = 0;
    for (const t of ticks) {
      expect(typeof t.missedDeadlines).toBe('number');
      missed = Math.max(missed, t.missedDeadlines ?? Infinity);
    }
    expect(missed).toBe(0);
    for (const t of ticks.slice(1)) expect(t.hz).toBeGreaterThan(29);
    expect(s.events['runtime.error']).toHaveLength(0);
    // lift và 3 bánh: 0 gói ghi trong cả phiên
    for (const n of NOT_DRIVEN) expect(writesSince(s.m1, n, t0)).toHaveLength(0);
    // 12 khớp được lái (yaw cổ tay ngoài bảng), mỗi khớp một servo: 12 servo nhận Goal ~ mỗi tick
    const goalServos = ALL20.filter((n) =>
      writesSince(s.m1, n, t0).some((w) => w.address === GOAL),
    );
    expect(goalServos.sort()).toEqual(
      ALL20.filter((n) => !NOT_DRIVEN.includes(n) && !UNMAPPED.includes(n)).sort(),
    );
    const goalPackets = writesSince(s.m1, 'left_pan', t0).filter((w) => w.address === GOAL).length;
    expect(goalPackets).toBeGreaterThanOrEqual(0.98 * 1800);
    // tay theo leader: khớp cơ học M1 đã rời tư thế lúc vào phiên, cả hai bên
    const q1 = s.m1.joints();
    for (const side of ['left', 'right']) {
      const moved = ARM.filter((j) => j !== 'gripper').map((j) =>
        Math.abs(q1[`${side}_${j}`]! - q0[`${side}_${j}`]!),
      );
      expect(Math.max(...moved)).toBeGreaterThan(0.1);
    }
    expect(q1['lift']).toBeCloseTo(q0['lift']!, 6);

    // dừng khẩn: gói tắt torque tới đủ 20 servo (gồm lift, servo B, bánh xe), mọi servo tắt
    await s.clock.drive(s.rt.estop());
    expect(await s.rt.getState()).toBe('estopped');
    for (const n of ALL20) expect(torqueWrites(s.m1, n, t1, 0).length).toBeGreaterThanOrEqual(1);
    expect(Object.values(torqueRaw(s.m1)).every((v) => v === 0)).toBe(true);
    // không bao giờ có gói bật torque tới lift, bánh xe
    for (const n of NOT_DRIVEN) expect(torqueWrites(s.m1, n, 0, 1)).toHaveLength(0);
    console.log(
      `[TM.10] ticks ${ticks.length}, missedDeadlines max ${missed}, hz min ${Math.min(...ticks.slice(1).map((t) => t.hz)).toFixed(2)}, jitter p95 max ${Math.max(...ticks.map((t) => t.jitterP95Ms)).toFixed(2)} ms, Goal packets left_pan ${goalPackets}`,
    );
  }, 120_000);

  it('TM.10.pair_drift: M1 v0.5 không ghép đôi: lỗi pair_mismatch bị từ chối (invalid_argument, field fault), không chạm M1 ảo', async () => {
    const s = setup();
    await ready(s);
    await s.clock.drive(s.rt.startTeleop({ map: SYM_MAP, fps: 30 }));
    await s.clock.runFor(500);
    const e = await err(s.rt.simFault({ role: 'follower', fault: 'pair_mismatch' }), s.clock);
    expect(e.code).toBe('runtime.invalid_argument');
    expect(e.detail?.['field']).toBe('fault');
    expect(s.m1.activeFaults).toEqual([]);
    await s.clock.runFor(500);
    expect(await s.rt.getState()).toBe('teleop');
    await s.clock.drive(s.rt.stop());
  }, 30_000);
});

describe('TM.10 lỗi giả theo loại tay', () => {
  it('TM.10.faults.names: danh sách cho Studio; SIM_FAULTS không đổi; mỗi lỗi M1 trỏ servo có thật', () => {
    expect(SIM_FAULTS).toEqual([
      'none',
      'overheat',
      'low_voltage',
      'disconnect',
      'motor_missing',
      'bus_timeout',
      'stuck_joint',
    ]);
    expect(DEVICE_SIM_FAULTS).toContain('pair_mismatch');
    for (const spec of Object.values(M1_SIM_FAULTS)) {
      for (const n of spec.target.split(',')) expect(ALL20).toContain(n);
    }
  });

  it('TM.10.faults.so101_reject: lỗi theo loại tay trên SO-101 → runtime.invalid_argument field=fault, không đổi gì', async () => {
    const s = setup();
    await connectLeader(s);
    for (const f of DEVICE_SIM_FAULTS) {
      const e = await err(s.rt.simFault({ role: 'leader', fault: f }), s.clock);
      expect(e.code).toBe('runtime.invalid_argument');
      expect(e.detail?.['field']).toBe('fault');
    }
    const e = await err(s.rt.simFault({ role: 'leader', fault: 'xyz' as never }), s.clock);
    expect(e.code).toBe('runtime.invalid_argument');
  });

  it('TM.10.faults.motor_missing: M1 motor_missing → yaw cổ tay trái (ID 21) im lặng, diagnose báo; none gỡ', async () => {
    const s = setup();
    await connectM1(s);
    await s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'motor_missing' }));
    expect(s.m1.activeFaults).toEqual([{ kind: 'silent', servo: 'left_wrist_yaw' }]);
    const diag = await s.clock.drive(s.rt.diagnose('follower'));
    const bad = diag.filter((d) => d.level === 'error').map((d) => d.motor);
    expect(bad).toContain('left_wrist_yaw');
    await s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'none' }));
    expect(s.m1.activeFaults).toHaveLength(0);
    const ok = await s.clock.drive(s.rt.diagnose('follower'));
    expect(ok.filter((d) => d.level === 'error')).toHaveLength(0);
  });

  it('TM.10.faults.overheat: M1 overheat → bit OVERHEAT ở left_shoulder; vào teleop bị từ chối bus.overheat, không bật torque', async () => {
    const s = setup();
    await ready(s);
    await s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'overheat' }));
    const t = s.clock.now();
    const e = await err(s.rt.startTeleop({ map: SYM_MAP, fps: 30 }), s.clock);
    expect(e.code).toBe('bus.overheat');
    expect(e.detail?.['motor']).toBe('left_shoulder');
    for (const n of ALL20) expect(torqueWrites(s.m1, n, t, 1)).toHaveLength(0);
  });

  it('TM.10.faults.stuck_joint: M1 stuck_joint → khuỷu trái kẹt lệch 30°, zero lệch quá 15°, calibrate báo hal.calibration_invalid', async () => {
    const s = setup();
    await connectM1(s);
    await s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'stuck_joint' }));
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'prepare' }));
    const e = await err(s.rt.runCalibrationStep({ role: 'follower', stepId: 'zero' }), s.clock);
    expect(e.code).toBe('hal.calibration_invalid');
    expect(String(e.detail?.['motor'])).toContain('left_elbow');
  });

  it('TM.10.faults.outside_soft_limits: tay ngoài giới hạn mềm → vào teleop bị từ chối hal.out_of_soft_limits, không servo nào bật', async () => {
    const s = setup();
    await ready(s);
    await s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'outside_soft_limits' }));
    const t = s.clock.now();
    const e = await err(s.rt.startTeleop({ map: SYM_MAP, fps: 30 }), s.clock);
    expect(e.code).toBe('hal.out_of_soft_limits');
    for (const n of ALL20) expect(torqueWrites(s.m1, n, t, 1)).toHaveLength(0);
  });

  it('TM.10.faults.wheel_torque_on: bánh xe đang bật torque → dừng khẩn tắt cả 3 bánh', async () => {
    const s = setup();
    await connectM1(s);
    await s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'wheel_torque_on' }));
    for (const w of M1_SIM_WHEELS) expect(s.m1.servo(w).getRaw('Torque_Enable')).toBe(1);
    await s.clock.drive(s.rt.estop());
    for (const w of M1_SIM_WHEELS) expect(s.m1.servo(w).getRaw('Torque_Enable')).toBe(0);
  });

  it('TM.10.faults.disconnect: M1 disconnect → rút USB ảo; none cắm lại', async () => {
    const s = setup();
    await connectM1(s);
    await s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'disconnect' }));
    for (const b of s.m1.busNames) expect(s.m1.bus(b).isUnplugged, b).toBe(true);
    await s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'none' }));
    for (const b of s.m1.busNames) expect(s.m1.bus(b).isUnplugged, b).toBe(false);
  });

  it('TM.10.twin: twinSetJoints M1 chỉ dời khớp đang tắt torque; khớp lạ → invalid_argument; trajectory → invalid_argument', async () => {
    const s = setup();
    await ready(s);
    await s.clock.drive(s.rt.twinSetJoints({ role: 'follower', joints: { left_pan: 0.3 } }));
    expect(s.m1.joints()['left_pan']).toBeCloseTo(0.3, 2);
    const e = await err(s.rt.twinSetJoints({ role: 'follower', joints: { nope: 1 } }), s.clock);
    expect(e.code).toBe('runtime.invalid_argument');
    const e2 = await err(
      s.rt.twinPlay({ role: 'follower', clip: { kind: 'trajectory', seed: 1 } }),
      s.clock,
    );
    expect(e2.code).toBe('runtime.invalid_argument');
    await s.clock.drive(s.rt.setTorque({ role: 'follower', on: true }));
    const before = s.m1.joints()['left_pan']!;
    await s.clock.drive(s.rt.twinSetJoints({ role: 'follower', joints: { left_pan: -0.4 } }));
    expect(s.m1.joints()['left_pan']).toBeCloseTo(before, 2);
  });
});

describe('TM.10 lỗi giả giữa teleop trên M1', () => {
  // M1 v0.5 không ghép đôi: bit lỗi ở servo đi đường giám sát servo của runtime (OVERHEAT, OVERLOAD kéo dài thì trip;
  // điện áp thấp chỉ cảnh báo, kiểm riêng ở dưới).
  const cases: readonly [string, readonly string[], number][] = [
    ['overheat', ['bus.overheat'], 1000],
    ['servo_overload', ['bus.stall'], 1000],
    ['disconnect', ['bus.disconnected'], 2 * P],
    // servo yaw im lặng: lần đọc của bus left hết hạn nóng, watchdog hoặc lỗi bus dừng phiên
    ['motor_missing', ['runtime.watchdog', 'bus.timeout', 'hal.motor_missing'], 250],
  ];
  for (const [fault, codes, within] of cases) {
    it(`TM.10.loop.${fault}: lỗi giả ${fault} giữa teleop → fault ${codes.join('/')} trong ${Math.round(within)} ms`, async () => {
      const s = setup();
      await ready(s);
      await s.clock.drive(s.rt.startTeleop({ map: SYM_MAP, fps: 30 }));
      await s.clock.runFor(500);
      const t = s.clock.now();
      await s.clock.drive(s.rt.simFault({ role: 'follower', fault: fault as 'overheat' }));
      await s.clock.runFor(1000);
      const f = s.events['runtime.state'].find((e) => e.t >= t && e.payload.state === 'fault')!;
      expect(f).toBeDefined();
      expect(codes).toContain(f.payload.error?.code);
      expect(f.t - t).toBeLessThanOrEqual(within);
      console.log(`[TM.10] loop.${fault}: ${f.payload.error?.code} sau ${(f.t - t).toFixed(1)} ms`);
    });
  }

  it('TM.10.loop.unplug_right: rút riêng bus right giữa teleop → fault bus.disconnected, tay trái giữ vị trí tới hết hạn giữ rồi tắt torque ở bus left và base', async () => {
    const s = setup();
    await ready(s);
    await s.clock.drive(s.rt.startTeleop({ map: SYM_MAP, fps: 30 }));
    await s.clock.runFor(500);
    const t = s.clock.now();
    s.m1.bus('right').unplug();
    await s.clock.runFor(200);
    const f = s.events['runtime.state'].find((e) => e.t >= t && e.payload.state === 'fault')!;
    expect(f).toBeDefined();
    expect(f.payload.error?.code).toBe('bus.disconnected');
    const holdMs = Number(f.payload.error?.detail?.['holdMs']);
    expect(holdMs).toBeGreaterThan(0);
    // đang giữ: servo tay trái còn lực, goal không đổi
    const left = M1_SIM_SERVOS.filter((x) => x.bus === 'left').map((x) => x.name);
    const goals = Object.fromEntries(left.map((n) => [n, s.m1.servo(n).get('Goal_Position')]));
    for (const n of left) expect(s.m1.servo(n).getRaw('Torque_Enable'), n).toBe(1);
    await s.clock.runFor(holdMs / 2);
    for (const n of left) {
      expect(s.m1.servo(n).getRaw('Torque_Enable'), n).toBe(1);
      expect(s.m1.servo(n).get('Goal_Position'), n).toBe(goals[n]);
    }
    // hết hạn giữ: bus left và base tắt torque dù bus right đã mất
    await s.clock.runFor(holdMs);
    const off = M1_SIM_SERVOS.filter((x) => x.bus !== 'right').map((x) => x.name);
    for (const n of off) expect(s.m1.servo(n).getRaw('Torque_Enable'), n).toBe(0);
    for (const n of left) expect(torqueWrites(s.m1, n, t, 0).length, n).toBeGreaterThanOrEqual(1);
    expect(await s.rt.getState()).toBe('fault');
  });

  it('TM.10.loop.low_voltage: điện áp thấp giữa teleop chỉ cảnh báo, phiên chạy tiếp', async () => {
    const s = setup();
    await ready(s);
    await s.clock.drive(s.rt.startTeleop({ map: SYM_MAP, fps: 30 }));
    await s.clock.runFor(500);
    const t = s.clock.now();
    await s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'low_voltage' }));
    await s.clock.runFor(1000);
    expect(
      s.events['runtime.state'].find((e) => e.t >= t && e.payload.state === 'fault'),
    ).toBeUndefined();
    expect(await s.rt.getState()).toBe('teleop');
    await s.clock.drive(s.rt.stop());
  });
});

describe('QC2 vòng 1 (m1-runtime-b)', () => {
  it('TM.10.lock.record_rollout: follower faibot_m1 → startRollout, startPolicyRollout bị từ chối (field followerType), không chạm thiết bị; startRecord mở từ lane m1-record (TM.14)', async () => {
    const s = setup();
    await ready(s);
    // startRollout: kiểm trước cả policy (chưa nạp policy vẫn ra lỗi M1)
    const t0 = s.clock.now();
    const e1 = await err(s.rt.startRollout({}), s.clock);
    expect(e1.code).toBe('runtime.invalid_argument');
    expect(e1.detail?.['field']).toBe('followerType');
    expect(e1.message).toMatch(/chưa chạy policy được với follower faibot_m1/);
    let loaded = false;
    const policy = {
      load: () => {
        loaded = true;
        return Promise.reject(new Error('không được gọi'));
      },
    };
    const rt = s.rt as unknown as {
      startPolicyRollout(r: { policy: typeof policy }): Promise<unknown>;
    };
    const e2 = await err(rt.startPolicyRollout({ policy }), s.clock);
    expect(e2.code).toBe('runtime.invalid_argument');
    expect(e2.detail?.['field']).toBe('followerType');
    expect(loaded).toBe(false);
    for (const n of ALL20) expect(writesSince(s.m1, n, t0)).toHaveLength(0);
    expect(await s.rt.getState()).toBe('idle');
    // startRecord giữa teleop: không còn bị khoá theo loại tay (chưa openDataset nên invalid_state), teleop chạy tiếp
    await s.clock.drive(s.rt.startTeleop({ map: SYM_MAP, fps: 30 }));
    await s.clock.runFor(200);
    const e3 = await err(s.rt.startRecord({ task: 'gắp' }), s.clock);
    expect(e3.code).toBe('runtime.invalid_state');
    expect(e3.detail?.['field']).toBeUndefined();
    expect(await s.rt.getState()).toBe('teleop');
    await s.clock.drive(s.rt.stop());
  });

  it('TM.10.sweep_estop: dừng khẩn giữa lượt quét kẹp của M1 ảo → kẹp đứng yên', async () => {
    const s = setup();
    await connectM1(s);
    for (const id of ['prepare', 'zero', 'gripper_range']) {
      await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: id }));
    }
    await s.clock.runFor(400);
    const g0 = s.m1.joints()['left_gripper']!;
    expect(g0).toBeLessThan(90); // đang quét
    await s.clock.drive(s.rt.estop());
    const g1 = s.m1.joints();
    await s.clock.runFor(M1_GRIPPER_SWEEP_MS);
    const g2 = s.m1.joints();
    expect(g2['left_gripper']).toBeCloseTo(g1['left_gripper']!, 6);
    expect(g2['right_gripper']).toBeCloseTo(g1['right_gripper']!, 6);
  });

  it('TM.10.reconnect_webserial: vai đã nối M1 ảo rồi nối lại qua WebSerial → simFault, twinSetJoints, simPresetCalibration bị từ chối, không chạm M1 ảo', async () => {
    const clock = new VirtualClock();
    const rig = new BasicRig({
      clock: { now: () => clock.now(), sleep: (ms) => clock.sleepUntil(clock.now() + ms) },
    });
    const arm = new FakeArm({ clock, role: 'follower', seed: 3 });
    const port = {
      open: () => Promise.resolve(),
      close: () => Promise.resolve(),
      readable: new ReadableStream<Uint8Array>(),
      writable: new WritableStream<Uint8Array>(),
    };
    const rt = createControlRuntime({
      clock,
      rig,
      emit: () => undefined,
      serial: { getPorts: () => Promise.resolve([port as never]) },
      plugins: {
        faibot_m1: createM1Plugin({ clock: simClockOf(clock) }),
        // tay WebSerial giả (không IO thật) để kết nối thành công
        so101_follower: fakePlugin('so101_follower', arm, new FakeProcedure(clock)),
      },
    });
    await clock.drive(rt.connect({ role: 'follower', type: 'faibot_m1', buses: fakeM1 }));
    await clock.drive(rt.disconnect('follower'));
    await clock.drive(
      rt.connect({
        role: 'follower',
        type: 'so101_follower',
        buses: { main: { kind: 'webserial' } },
      }),
    );
    const m1 = rig.m1('follower');
    const q0 = m1.joints();
    for (const p of [
      () => rt.simFault({ role: 'follower', fault: 'pair_mismatch' }),
      () => rt.simFault({ role: 'follower', fault: 'overheat' }),
      () => rt.twinSetJoints({ role: 'follower', joints: { left_pan: 0.5 } }),
      () => rt.twinPlay({ role: 'follower', clip: { kind: 'sweep' } }),
      () => rt.simPresetCalibration('follower'),
    ]) {
      expect((await err(p(), clock)).code).toBe('runtime.invalid_argument');
    }
    expect(m1.activeFaults).toHaveLength(0);
    expect(m1.joints()).toEqual(q0);
  });

  it('TM.10.overload_load: servo_overload → left_shoulder báo tải 900 ‰ và bit OVERLOAD; none gỡ', async () => {
    const s = setup();
    await connectM1(s);
    await s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'servo_overload' }));
    const sv = s.m1.servo('left_shoulder');
    expect(sv.get('Present_Load')).toBe(900);
    expect(sv.statusBits & 32).toBe(32);
    await s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'none' }));
    expect(s.m1.servo('left_shoulder').statusBits & 32).toBe(0);
  });
});

describe('TM.10 bảng servo: sim và hal trùng nhau', () => {
  it('TM.10.table: 18 servo trùng tên, ID, model, vai trò, khớp, bus; không cặp ghép đôi (P-L), bản P-A trùng', () => {
    const key = (s: {
      name: string;
      id: number;
      model: string;
      role: string;
      joint: string | null;
      bus: string;
    }) => `${s.id}:${s.name}:${s.model}:${s.role}:${s.joint ?? '-'}:${s.bus}`;
    expect(M1_SIM_SERVOS.map(key)).toEqual(M1_SERVOS.map(key));
    expect(m1SimServos(true).map(key)).toEqual(m1Servos(true).map(key));
    expect(M1_SIM_PAIRS).toEqual(M1_PAIRS);
    expect(M1_PAIRS).toEqual({});
    expect(M1_SIM_PA_PAIRS).toEqual(M1_PA_PAIRS);
    expect(new Set(M1_SERVOS.map((x) => x.id)).size).toBe(18);
  });

  it('TM.10.table_plugin: JointSpec của plugin khớp bảng sim: servo chính, servo B mirrored, model; auxServos = bánh xe sim', () => {
    const plugin = createM1Plugin();
    const byName = new Map(M1_SIM_SERVOS.map((x) => [x.name, x]));
    expect(plugin.joints).toEqual(m1JointSpecs());
    for (const j of plugin.joints) {
      const main = byName.get(j.name)!;
      expect(j.motorId).toBe(main.id);
      expect(j.model).toBe(main.model);
      const servos = j.servos!;
      expect(j.bus).toBe(main.bus);
      expect(servos[0]).toEqual({
        name: main.name,
        motorId: main.id,
        model: main.model,
        bus: main.bus,
      });
      const b = M1_SIM_PAIRS[j.name];
      if (b) {
        const sb = byName.get(b)!;
        expect(servos).toHaveLength(2);
        expect(servos[1]).toEqual({
          name: sb.name,
          motorId: sb.id,
          model: sb.model,
          mirrored: true,
        });
        expect(sb.role).toBe('pair_b');
      } else {
        expect(servos).toHaveLength(1);
      }
    }
    const wheels = M1_SIM_SERVOS.filter((x) => x.role === 'wheel');
    expect(plugin.auxServos).toEqual(
      wheels.map((w) => ({ name: w.name, motorId: w.id, model: w.model, bus: 'base' })),
    );
    expect(M1_AUX_SERVOS).toEqual(plugin.auxServos);
    // 15 khớp + 3 bánh = 18 ID, không trùng
    const ids = [
      ...plugin.joints.flatMap((j) => (j.servos ?? []).map((x) => x.motorId)),
      ...(plugin.auxServos ?? []).map((x) => x.motorId),
    ];
    expect(ids).toHaveLength(18);
    expect(new Set(ids).size).toBe(18);
  });
});

describe('TM.10 nạp lại calibration khi torque đang bật (hal.torque_on)', () => {
  it('TM.10.torque_on: useDeviceCalibration khi follower giữ lực → hal.torque_on (role, motors), giữ bản cũ, không ghi gói nào; tắt torque rồi nạp được', async () => {
    const s = setup();
    await connectM1(s);
    await s.clock.drive(s.rt.simPresetCalibration('follower'));
    const old = await s.rt.getDeviceCalibration('follower');
    await s.clock.drive(s.rt.setTorque({ role: 'follower', on: true }));
    const on0 = torqueRaw(s.m1);
    const t = s.clock.now();
    const other = m1SimCalibration({ ...s.m1.zeros, left_pan: s.m1.zeros['left_pan']! + 5 });
    const e = await err(
      s.rt.useDeviceCalibration({ role: 'follower', calibration: other }),
      s.clock,
    );
    expect(e.code).toBe('hal.torque_on');
    expect(e.detail?.['role']).toBe('follower');
    expect(String(e.detail?.['motors'])).toContain('left_pan');
    expect(e.message).toMatch(/tắt torque/);
    // bản đang dùng giữ nguyên; runtime không tự tắt torque (tay không rơi), không ghi gói nào
    expect(await s.rt.getDeviceCalibration('follower')).toEqual(old);
    expect(torqueRaw(s.m1)).toEqual(on0);
    for (const n of ALL20) expect(writesSince(s.m1, n, t)).toHaveLength(0);
    expect(await s.rt.getState()).toBe('idle');
    // người dùng tắt torque rồi nạp lại: được
    await s.clock.drive(s.rt.setTorque({ role: 'follower', on: false }));
    await s.clock.drive(s.rt.useDeviceCalibration({ role: 'follower', calibration: other }));
    expect(await s.rt.getDeviceCalibration('follower')).toEqual(other);
  });
});

export type { ArmRole };
