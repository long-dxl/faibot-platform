// SPDX-License-Identifier: Apache-2.0
// WP-206: điểm ghép control.worker qua đường thật runtime ↔ HAL SO-101 ↔ StsBus ↔ FakeSerialTransport ↔
// bus ảo (không dùng tay giả của runtime/test). T2.1, T2.3, T2.4, T1.7 trên cùng đường.
import type { ArmRole, RuntimeApi, RuntimeEvents } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import type { Runtime } from '../src/index.ts';
import { VirtualClock, mean } from '../src/index.ts';
import {
  BasicRig,
  createControlRuntime,
  simClockOf,
  type ControlApi,
} from '../src/worker/index.ts';
import { rng } from './fakes.ts';

const SYNC_WRITE = 0x83;
const GOAL = 42;
const P = 1000 / 30;

type Log = { [K in keyof RuntimeEvents]: { t: number; payload: RuntimeEvents[K] }[] };

interface GoalWrite {
  readonly t: number;
  readonly id: number;
  readonly goal: number;
}

function setup(o: { loss?: number; jitter?: boolean } = {}) {
  // Timer trong worker dậy muộn 0–2 ms, 1% muộn 4 ms (như test bộ lập lịch).
  const r = rng(7);
  const clock = new VirtualClock(
    o.jitter ? { timerLatency: () => (r() < 0.01 ? 4 : r() * 2) } : {},
  );
  const sim = { now: () => clock.now(), sleep: (ms: number) => clock.sleepUntil(clock.now() + ms) };
  const goals: GoalWrite[] = [];
  // `loss` là tỉ lệ lần SYNC_READ (vòng 30 Hz) bị mất một gói trả lời: luật lỗi của bus ảo áp cho từng gói
  // trả lời, 6 servo mỗi lần đọc, nên xác suất mỗi gói là 1 − (1 − loss)^(1/6). Lệnh ghi EEPROM không thử
  // lại (như LeRobot), nên không giả mất gói cho chúng.
  const perReply = o.loss ? 1 - Math.pow(1 - o.loss, 1 / 6) : 0;
  const faults = o.loss
    ? [{ kind: 'drop' as const, probability: perReply, instruction: 0x82 }]
    : [];
  const rig = new BasicRig({
    clock: sim,
    faults: { leader: faults, follower: faults },
    onRequest: (role, instr, params, atMs) => {
      if (role !== 'follower' || instr !== SYNC_WRITE || params[0] !== GOAL) return;
      const len = params[1]!;
      for (let i = 2; i + len < params.length + 1; i += len + 1) {
        const raw = params[i + 1]! | (params[i + 2]! << 8);
        const goal = raw & 0x8000 ? -(raw & 0x7fff) : raw;
        goals.push({ t: atMs, id: params[i]!, goal });
      }
    },
  });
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
    emit: (e, payload) => {
      (events[e] as { t: number; payload: unknown }[]).push({ t: clock.now(), payload });
    },
  });
  const req = (role: ArmRole) => ({
    role,
    type: `so101_${role}`,
    buses: { main: { kind: 'fake' as const } },
  });
  return { clock, rig, rt, events, goals, req };
}

async function connectBoth(s: ReturnType<typeof setup>) {
  for (const role of ['leader', 'follower'] as const) {
    await s.clock.drive(s.rt.connect(s.req(role)));
    await s.clock.drive(s.rt.simPresetCalibration(role));
  }
}

/**
 * T2.3 trên thanh ghi: mọi Goal_Position ghi xuống follower nằm trong [Min, Max]_Position_Limit; bước ≤ giới hạn
 * (khớp thân: `maxStepRaw` bước; gripper: `maxStep100` phần trăm dải).
 */
function checkGoals(s: ReturnType<typeof setup>, maxStepRaw: number, maxStep100 = 5) {
  const cal = s.rig.arm('follower').calibration();
  const byId = new Map(Object.values(cal).map((c) => [c.id, c]));
  const last = new Map<number, number>();
  let out = 0;
  let over = 0;
  let maxStep = 0;
  for (const g of s.goals) {
    const c = byId.get(g.id)!;
    if (g.goal < c.range_min || g.goal > c.range_max) out++;
    const prev = last.get(g.id);
    if (prev !== undefined) {
      const st = Math.abs(g.goal - prev);
      maxStep = Math.max(maxStep, st);
      // gripper (ID 6) quy đổi 0–100 trên dải của nó; khớp thân theo độ
      const lim =
        g.id === 6 ? Math.ceil((maxStep100 * (c.range_max - c.range_min)) / 100) + 1 : maxStepRaw;
      if (st > lim) over++;
    }
    last.set(g.id, g.goal);
  }
  return { out, over, maxStep };
}

describe('createControlRuntime (WP-206)', () => {
  it('đối tượng trả về thoả RuntimeApi và SimControlApi', () => {
    const s = setup();
    const api: RuntimeApi = s.rt;
    const methods: (keyof ControlApi)[] = [
      'connect',
      'disconnect',
      'setTorque',
      'diagnose',
      'startTeleop',
      'stop',
      'estop',
      'reset',
      'setSafety',
      'listCalibrationSteps',
      'runCalibrationStep',
      'stopCalibrationRange',
      'finishCalibration',
      'cancelCalibration',
      'applyCalibration',
      'readCalibration',
      'useCalibration',
      'getState',
      'simFault',
      'simPresetCalibration',
      'twinSetJoints',
      'twinPlay',
    ];
    for (const m of methods) expect(typeof s.rt[m], m).toBe('function');
    expect(api).toBe(s.rt);
  });

  it('kết nối hai tay ảo qua HAL thật, chẩn đoán đạt, torque đọc thật', async () => {
    const s = setup();
    const info = await s.clock.drive(s.rt.connect(s.req('follower')));
    expect(info).toMatchObject({ role: 'follower', type: 'so101_follower' });
    const d = await s.clock.drive(s.rt.diagnose('follower'));
    expect(d.filter((x) => x.level === 'error')).toEqual([]);
    await expect(
      s.clock.drive(
        s.rt.connect({ ...s.req('leader'), buses: { main: { kind: 'webserial' as const } } }),
      ),
    ).rejects.toMatchObject({ code: 'runtime.invalid_argument' });
  });

  it('disconnect ném lỗi (bus còn chốt dừng khẩn) vẫn bỏ tay khỏi danh sách tay ảo đang kết nối', async () => {
    const s = setup();
    await connectBoth(s);
    // Đang dừng khẩn: runtime từ chối trước khi ngắt, tay vẫn kết nối và vẫn đặt lỗi giả được.
    const estop = s.rt.estop();
    await expect(s.clock.drive(s.rt.disconnect('follower'))).rejects.toMatchObject({
      code: 'runtime.invalid_state',
    });
    await s.clock.drive(estop, 2_000);
    await s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'none' }));
    // Bus còn chốt: HAL không tắt được torque nên ngắt báo lỗi, nhưng tay đã bị bỏ.
    await expect(s.clock.drive(s.rt.disconnect('follower'), 2_000)).rejects.toMatchObject({
      code: 'bus.halted',
    });
    expect(await s.clock.drive(s.rt.getArm('follower'))).toBeNull();
    await expect(
      s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'none' })),
    ).rejects.toMatchObject({ code: 'runtime.invalid_argument' });
  });

  it('T2.1 + T2.3 qua đường thật: teleop 10 phút, timer kiểu worker', async () => {
    const s = setup({ jitter: true });
    await connectBoth(s);
    await s.clock.drive(s.rt.setTorque({ role: 'follower', on: true }));
    await s.clock.drive(s.rt.startTeleop({ map: identity(), fps: 30 }));
    await s.clock.runFor(10 * 60_000);
    await s.clock.drive(s.rt.stop());
    const ticks = s.events['runtime.tick'].map((e) => e.payload);
    const hz = mean(ticks.map((t) => t.hz));
    const jitter = Math.max(...ticks.map((t) => t.jitterP95Ms));
    // 5°/tick ≈ 56,9 bước; cộng 1 bước do int() cắt khi quy đổi
    const g = checkGoals(s, Math.ceil((5 * 4095) / 360) + 1);
    console.info(
      `WP-206 T2.1/T2.3: ${ticks.length} cửa sổ, hz TB ${hz.toFixed(3)}, jitter p95 lớn nhất ${jitter.toFixed(2)} ms, ` +
        `lỗi bus TB ${(mean(ticks.map((t) => t.busErrorRate)) * 100).toFixed(2)}%, ${s.goals.length} goal ghi, ` +
        `ngoài biên ${g.out}, vượt bước ${g.over}, bước lớn nhất ${g.maxStep}`,
    );
    expect(Math.abs(hz - 30)).toBeLessThanOrEqual(0.3);
    expect(jitter).toBeLessThanOrEqual(5);
    expect(s.goals.length).toBeGreaterThan(17_000 * 6 * 0.9);
    expect(g.out).toBe(0);
    expect(g.over).toBe(0);
    expect(s.events['runtime.error']).toEqual([]);
    // follower bám leader
    const joints = s.events['runtime.joints'];
    expect(joints.some((e) => e.payload.role === 'leader')).toBe(true);
  }, 300_000);

  it('T2.3 qua đường thật với 2% lần SYNC_READ mất gói: 0 goal ngoài biên, bước ≤ giới hạn (kể cả qua các lần watchdog)', async () => {
    const s = setup({ loss: 0.02 });
    await connectBoth(s);
    await s.clock.drive(s.rt.setTorque({ role: 'follower', on: true }));
    let faults = 0;
    const end = s.clock.now() + 5 * 60_000;
    while (s.clock.now() < end) {
      await s.clock.drive(s.rt.startTeleop({ map: identity(), fps: 30 }));
      while (s.clock.now() < end && (await s.rt.getState()) === 'teleop') {
        await s.clock.runFor(1_000);
      }
      if ((await s.rt.getState()) === 'fault') {
        faults++;
        await s.clock.drive(s.rt.reset());
        await s.clock.drive(s.rt.setTorque({ role: 'follower', on: true }));
      }
    }
    if ((await s.rt.getState()) === 'teleop') await s.clock.drive(s.rt.stop());
    const g = checkGoals(s, Math.ceil((5 * 4095) / 360) + 1);
    const codes = new Set(s.events['runtime.error'].map((e) => e.payload.code));
    console.info(
      `WP-206 T2.3 (2% mất gói, 5 phút): ${s.goals.length} goal ghi, ngoài biên ${g.out}, vượt bước ${g.over}, ` +
        `bước lớn nhất ${g.maxStep}; watchdog dừng phiên ${faults} lần (mã ${[...codes].join(', ')})`,
    );
    expect(s.goals.length).toBeGreaterThan(1_000);
    expect(g.out).toBe(0);
    expect(g.over).toBe(0);
  }, 300_000);

  it('D1a qua đường thật: follower bám leader ảo tự chạy, mọi khớp lệch < 15 (wrist_roll là khớp nhanh nhất)', async () => {
    const s = setup();
    await connectBoth(s);
    await s.clock.drive(s.rt.startTeleop({ map: identity(), fps: 30 }));
    await s.clock.runFor(3_000);
    const from = s.events['runtime.joints'].length;
    await s.clock.runFor(20_000);
    await s.clock.drive(s.rt.stop());
    const last: Partial<Record<ArmRole, Readonly<Record<string, number>>>> = {};
    const worst: Record<string, number> = {};
    for (const e of s.events['runtime.joints'].slice(from - 2)) {
      last[e.payload.role] = e.payload.values;
      if (e.payload.role !== 'follower' || !last.leader) continue;
      for (const [k, v] of Object.entries(e.payload.values)) {
        worst[k] = Math.max(worst[k] ?? 0, Math.abs(last.leader[k]! - v));
      }
    }
    console.info(
      `WP-206 D1a bám: lệch lớn nhất ${Object.entries(worst)
        .map(([k, v]) => `${k} ${v.toFixed(1)}`)
        .join(', ')}`,
    );
    expect(Object.keys(worst)).toHaveLength(6);
    for (const [k, v] of Object.entries(worst)) expect(v, k).toBeLessThan(15);
  }, 60_000);

  for (const role of ['leader', 'follower'] as const) {
    it(`T2.4 qua đường thật: rút USB ảo ${role} → fault ≤ 200 ms, có lỗi`, async () => {
      const s = setup();
      await connectBoth(s);
      await s.clock.drive(s.rt.setTorque({ role: 'follower', on: true }));
      await s.clock.drive(s.rt.startTeleop({ map: identity(), fps: 30 }));
      await s.clock.runFor(2_000 + P / 2);
      await s.clock.drive(s.rt.simFault({ role, fault: 'disconnect' }));
      const u = s.clock.now();
      await s.clock.runFor(1_000);
      const f = s.events['runtime.state'].find((e) => e.payload.state === 'fault');
      expect(f).toBeDefined();
      expect(f!.t - u).toBeLessThanOrEqual(200);
      expect(s.events['runtime.error'].length).toBeGreaterThan(0);
      console.info(
        `WP-206 T2.4 ${role}: fault sau ${(f!.t - u).toFixed(1)} ms, mã ${f!.payload.error?.code}`,
      );
    });
  }

  it('simFault qua HAL thật: thiếu servo, quá nhiệt, thay lỗi cũ, none gỡ hết; kẹt khớp không xoay được', async () => {
    const s = setup();
    await s.clock.drive(s.rt.connect(s.req('follower')));
    const codes = async () =>
      (await s.clock.drive(s.rt.diagnose('follower')))
        .filter((d) => d.level !== 'ok')
        .map((d) => `${d.motor}:${d.code}`);
    await s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'motor_missing' }));
    expect(await codes()).toEqual(['wrist_flex:hal.motor_missing']);
    // Đặt lỗi mới thay lỗi cũ: servo 4 trả lời lại.
    await s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'overheat' }));
    expect(await codes()).toEqual(['elbow_flex:bus.overheat']);
    await s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'none' }));
    expect(await codes()).toEqual([]);
    await expect(
      s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'bus_timeout' })),
    ).rejects.toMatchObject({ code: 'runtime.invalid_argument' });

    // Kẹt khớp: không có bit lỗi, nhưng tay người không xoay được wrist_flex.
    await s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'stuck_joint' }));
    expect(await codes()).toEqual([]);
    const bus = s.rig.bus('follower');
    const before = bus.servo(4)!.actualPosition;
    const pan = bus.servo(1)!.actualPosition;
    await s.clock.drive(
      s.rt.twinSetJoints({ role: 'follower', joints: { wrist_flex: 0.5, shoulder_pan: 0.5 } }),
    );
    await s.clock.drive(s.rt.diagnose('follower'));
    expect(bus.servo(4)!.actualPosition).toBe(before);
    expect(bus.servo(1)!.actualPosition).not.toBe(pan);
  });

  it('useCalibration qua HAL thật: trùng servo thì dùng, lệch thì hal.calibration_mismatch; readCalibration không đổi trạng thái', async () => {
    const s = setup();
    const rt = s.rt as unknown as Runtime;
    const file = s.rig.arm('follower').calibration();
    s.rig.arm('follower').writeCalibration(file);
    await s.clock.drive(s.rt.connect(s.req('follower')));
    expect(rt.armInfo('follower')?.calibrated).toBe(false);
    const a = await s.clock.drive(s.rt.readCalibration('follower'));
    const b = await s.clock.drive(s.rt.readCalibration('follower'));
    expect(a).toEqual(b);
    expect(rt.armInfo('follower')?.calibrated).toBe(false);
    const bad = { ...file, gripper: { ...file.gripper!, range_max: file.gripper!.range_max - 1 } };
    await expect(
      s.clock.drive(s.rt.useCalibration({ role: 'follower', calibration: bad })),
    ).rejects.toMatchObject({ code: 'hal.calibration_mismatch' });
    expect(rt.armInfo('follower')?.calibrated).toBe(false);
    await s.clock.drive(s.rt.useCalibration({ role: 'follower', calibration: file }));
    expect(rt.armInfo('follower')?.calibrated).toBe(true);
  });

  it('configure qua HAL thật: connect không ghi cấu hình; startTeleop cấu hình cả hai tay, follower bật torque', async () => {
    const s = setup();
    await connectBoth(s);
    const rdt = (role: ArmRole) => s.rig.bus(role).servos.map((x) => x.getRaw('Return_Delay_Time'));
    const torque = (role: ArmRole) => s.rig.bus(role).servos.map((x) => x.getRaw('Torque_Enable'));
    expect(rdt('follower').every((v) => v === 250)).toBe(true);
    expect(torque('follower').every((v) => v === 0)).toBe(true);
    await s.clock.drive(s.rt.startTeleop({ map: identity(), fps: 30 }));
    expect(rdt('follower').every((v) => v === 0)).toBe(true);
    expect(rdt('leader').every((v) => v === 0)).toBe(true);
    expect(torque('follower').every((v) => v === 1)).toBe(true);
    expect(torque('leader').every((v) => v === 0)).toBe(true);
    await s.clock.runFor(1_000);
    expect(await s.rt.getState()).toBe('teleop');
    await s.clock.drive(s.rt.stop());
  });

  it('T1.7 qua đường thật: calibrate đủ bước bằng tay ảo quét khớp; huỷ thì thanh ghi về bản chụp', async () => {
    const s = setup();
    await s.clock.drive(s.rt.connect(s.req('follower')));
    const regs = () =>
      s.rig
        .bus('follower')
        .servos.map((x) => [
          x.get('Homing_Offset'),
          x.getRaw('Min_Position_Limit'),
          x.getRaw('Max_Position_Limit'),
        ]);
    const before = regs();
    const steps = (await s.rt.listCalibrationSteps('follower')).map((x) => x.id);
    // huỷ sau bước đặt giữa
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: steps[0]! }));
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: steps[1]! }));
    expect(regs()).not.toEqual(before);
    await s.clock.drive(s.rt.cancelCalibration('follower'));
    expect(regs()).toEqual(before);

    // chạy đủ: bước ghi biên độ tự cho tay quét (autoMotion)
    for (const id of steps.slice(0, 2)) {
      await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: id }));
    }
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: steps[2]! }));
    await s.clock.runFor(6 * 3_000 + 500);
    await s.clock.drive(s.rt.stopCalibrationRange('follower'));
    const range = s.events['runtime.calibration.range'];
    expect(range.length).toBeGreaterThan(10);
    expect(Object.keys(range.at(-1)!.payload.motors)).not.toContain('wrist_roll');
    const cal = await s.clock.drive(s.rt.finishCalibration('follower'));
    expect(await s.rt.getState()).toBe('idle');
    // file xuất trùng thanh ghi trên servo
    const now = regs();
    Object.values(cal).forEach((c) => {
      expect(now[c.id - 1]).toEqual([c.homing_offset, c.range_min, c.range_max]);
    });
    // biên độ quét gần đủ dải khớp
    const sp = cal.shoulder_pan!;
    expect(sp.range_max - sp.range_min).toBeGreaterThan(2_400);
  }, 60_000);
});

function identity() {
  const m = ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'];
  return {
    leaderType: 'so101_leader',
    followerType: 'so101_follower',
    rules: m.map((x) => ({ leader: x, follower: x, scale: 1, offset: 0 })),
  };
}

describe('simClockOf: đồng hồ bus ảo trên đồng hồ thô của trình duyệt', () => {
  it('sleep chỉ trả về khi now() đã nhích tới mốc, kể cả khi bộ hẹn giờ dậy sớm hơn bước đồng hồ', async () => {
    // Giả worker Chrome: now() làm thô 0,1 ms, sleepUntil dậy ngay (setTimeout(0) nhanh hơn bước đồng hồ).
    let t = 1000;
    let wakes = 0;
    const coarse = {
      timeOrigin: 0,
      now: () => Math.floor(t * 10) / 10,
      sleepUntil: () => {
        wakes++;
        t += 0.03;
        return Promise.resolve();
      },
    };
    const c = simClockOf(coarse);
    const start = c.now();
    await c.sleep(0.05);
    expect(c.now()).toBeGreaterThan(start);
    expect(c.now()).toBeGreaterThanOrEqual(start + 0.05);
    expect(wakes).toBeGreaterThan(1);
    // ms = 0: không chờ đồng hồ nhích (đồng hồ ảo trong test không tự tiến).
    wakes = 0;
    await c.sleep(0);
    expect(wakes).toBe(1);
  });
});
