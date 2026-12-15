// SPDX-License-Identifier: Apache-2.0
// ML.7, ML.8, ML.9, ML.13 (lane m1lite-runtime) trên plugin bản gọn giả (`fake-lite.ts`), đồng hồ ảo:
// - ML.7: deadman, watchdog nguồn 250 ms, số thứ tự, hạn sống, xung đột theo nhóm, nhả sau dừng khẩn, trần theo độ cao
//   lift, bão hoà bánh co cả thân, đế khoá khi thiếu `base` hoặc lift chưa về gốc.
// - ML.8: teleop một leader (trái, phải, đối xứng) 60 s ở 30 Hz không lỡ hạn; tay không được lái giữ vị trí đọc sau
//   `configure`; hai leader; không leader (jog).
// - ML.9: action luôn 16 chiều; chặn ghi khi lift chưa về gốc (ở runtime); dốc mm/tick của lift cho mọi nguồn.
// - ML.13: nguồn policy (cục bộ và qua cổng có `onConnectionChange` như bridge): đế 0, lift giữ dù model xuất gì.
import type {
  ActionChunk,
  ArmConnectRequest,
  ContractError,
  JointMap,
  MotionCommand,
  MotionSource,
  MotionStatus,
  Observation,
  PolicyRuntime,
  PolicySpec,
} from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import { Runtime, VirtualClock, toContractError, type RuntimeDeps } from '../src/index.ts';
import { compileJointMap } from '../src/jointmap.ts';
import { bodyToWheelRaw, wheelRawToBody } from '../src/motion/omni.ts';
import { createRecordLinkPair, FakeRecorder } from '../src/testing/index.ts';
import { lerobotDatasetMeta } from '../src/worker/meta.ts';
import {
  FakeLiteArm,
  LITE_ARM,
  LITE_ARM_KEYS,
  LITE_BASE,
  LITE_LIFT,
  LITE_KEYS,
  LITE_TYPE,
  liteCalibration,
  litePlugin,
} from './fake-lite.ts';
import {
  FakeArm,
  FakeProcedure,
  MOTORS,
  fakePlugin,
  testNormalizer,
  type EventLog,
} from './fakes.ts';
import fixtures from './fixtures/lekiwi-omni-0.6.1.json' with { type: 'json' };

/** Người cầm leader: chậm, trong biên. */
function human(phase: number) {
  return (t: number): Record<string, number> =>
    Object.fromEntries(
      MOTORS.map((m, i) => [
        `${m}.pos`,
        m === 'gripper'
          ? 50 + 30 * Math.sin(t / 900 + i + phase)
          : 40 * Math.sin(t / 1300 + i + phase),
      ]),
    );
}

interface Setup {
  clock: VirtualClock;
  rt: Runtime;
  arm: FakeLiteArm;
  leader: FakeArm;
  second: FakeArm;
  events: EventLog;
  motion: MotionStatus[];
  recorder: FakeRecorder;
  send: (source: MotionSource, c: Partial<MotionCommand>) => Promise<unknown>;
}

function setup(o: Parameters<typeof litePlugin>[1] & { homingMs?: number } = {}): Setup {
  const clock = new VirtualClock();
  const leader = new FakeArm({ clock, role: 'leader', seed: 3, trajectory: human(0) });
  const second = new FakeArm({ clock, role: 'leader', seed: 4, trajectory: human(2) });
  const arm = new FakeLiteArm({
    clock,
    ...(o.homingMs !== undefined ? { homingMs: o.homingMs } : {}),
    liftLocked: o.lift === false,
  });
  const events: EventLog = {
    'runtime.state': [],
    'runtime.tick': [],
    'runtime.joints': [],
    'runtime.error': [],
    'runtime.calibration.range': [],
    'runtime.record': [],
    'runtime.servo': [],
  };
  const motion: MotionStatus[] = [];
  const link = createRecordLinkPair();
  let opened = 0;
  const deps: RuntimeDeps = {
    clock,
    plugins: {
      fake_leader: {
        ...fakePlugin('fake_leader', leader, new FakeProcedure(clock)),
        // Leader thứ hai cùng loại: connect trả thiết bị theo lần mở.
        connect: () => Promise.resolve(opened++ === 0 ? leader : second),
      },
      [LITE_TYPE]: litePlugin(arm, o),
    },
    openTransports: () => Promise.resolve({ transports: {} }),
    emit: (event, payload) => {
      (events[event] as { t: number; payload: unknown }[]).push({ t: clock.now(), payload });
    },
    emitMotion: (_e, p) => motion.push(p),
    createNormalizer: testNormalizer,
    datasetMeta: lerobotDatasetMeta,
    recordLink: link.runtime,
  };
  const recorder = new FakeRecorder({ clock, port: link.recorder });
  const rt = new Runtime(deps);
  const seqs: Partial<Record<MotionSource, number>> = {};
  const send = (source: MotionSource, c: Partial<MotionCommand>) => {
    const seq = (seqs[source] = (seqs[source] ?? -1) + 1);
    return rt.setMotionCommand({
      source,
      seq,
      t: clock.timeOrigin + clock.now(),
      ttlMs: 200,
      deadman: true,
      ...c,
    });
  };
  return { clock, rt, arm, leader, second, events, motion, recorder, send };
}

const fake = { left: { kind: 'fake' as const }, right: { kind: 'fake' as const } };
const followerReq: ArmConnectRequest = { role: 'follower', type: LITE_TYPE, buses: fake };

async function connect(s: Setup, withLeader = true): Promise<void> {
  if (withLeader) {
    await s.clock.drive(
      s.rt.connect({ role: 'leader', type: 'fake_leader', buses: { main: { kind: 'fake' } } }),
    );
    await s.clock.drive(
      s.rt.useCalibration({ role: 'leader', calibration: structuredClone(s.leader.regs) }),
    );
  }
  await s.clock.drive(s.rt.connect(followerReq));
  await s.clock.drive(s.rt.useCalibration({ role: 'follower', calibration: liteCalibration() }));
}

async function err(p: Promise<unknown>, clock: VirtualClock): Promise<ContractError> {
  try {
    await clock.drive(p);
  } catch (e) {
    return toContractError(e);
  }
  throw new Error('không ném');
}

/** Gửi lại lệnh giữ mỗi 50 ms trong `ms`. */
async function hold(s: Setup, source: MotionSource, c: Partial<MotionCommand>, ms: number) {
  const acks: unknown[] = [];
  for (let t = 0; t < ms; t += 50) {
    acks.push(await s.clock.drive(s.send(source, c)));
    await s.clock.runFor(50);
  }
  return acks as { accepted: boolean; code?: string }[];
}

/** Phím giữ liên tục (UI gửi lại mỗi 50 ms) chạy nền tới khi gọi hàm trả về. */
function autorepeat(s: Setup, source: MotionSource, c: Partial<MotionCommand>) {
  const acks: { accepted: boolean; code?: string }[] = [];
  let on = true;
  const loop = (async () => {
    while (on) {
      acks.push((await s.send(source, c)) as { accepted: boolean; code?: string });
      await s.clock.sleepUntil(s.clock.now() + 50);
    }
  })();
  return {
    acks,
    stop: async () => {
      on = false;
      await s.clock.drive(loop);
    },
  };
}

const ARM_NAMES = LITE_ARM_KEYS.map((k) => k.slice(0, -4));
/** Không leader: mọi khớp qua `motion`. */
const MOTION_ALL: JointMap = {
  leaderType: 'fake_leader',
  followerType: LITE_TYPE,
  rules: [],
  motion: [...ARM_NAMES, 'x', 'y', 'theta', 'lift_axis'],
};

/** Một leader, chế độ trái/phải/đối xứng (đối xứng đổi dấu pan và wrist_roll ở tay phải), đế và lift qua motion. */
function oneLeader(mode: 'left' | 'right' | 'mirror', motion = true): JointMap {
  const rule = (side: 'left' | 'right', m: string, sign: number) => ({
    leader: m,
    follower: `arm_${side}_${m}`,
    scale: sign,
    offset: 0,
  });
  const flip = (m: string) => (m === 'shoulder_pan' || m === 'wrist_roll' ? -1 : 1);
  const rules =
    mode === 'mirror'
      ? LITE_ARM.flatMap((m) => [rule('left', m, 1), rule('right', m, flip(m))])
      : LITE_ARM.map((m) => rule(mode, m, 1));
  return {
    leaderType: 'fake_leader',
    followerType: LITE_TYPE,
    rules,
    ...(motion ? { motion: ['x', 'y', 'theta', 'lift_axis'] } : {}),
  };
}

const sentKeys = (a: FakeLiteArm) => new Set(a.sent.flatMap((x) => Object.keys(x.action)));
const errors = (s: Setup, code: string) =>
  s.events['runtime.error'].filter((e) => e.payload.code === code);

describe('QC contracts: khoá đầy đủ và bảng ghép bản gọn', () => {
  it('ML.7.map: dòng ghép trỏ trục đế, lift, hay khớp đế khoá → invalid_joint_map; motion thiếu một trục đế → invalid', () => {
    const clock = new VirtualClock();
    const arm = new FakeLiteArm({ clock });
    const f = litePlugin(arm);
    const leader = {
      type: 'fake_leader',
      joints: fakePlugin('x', new FakeArm({ clock, role: 'leader' }), new FakeProcedure(clock))
        .joints,
    };
    const code = (map: JointMap, fp = f): string => {
      try {
        compileJointMap(map, leader, fp);
      } catch (e) {
        return toContractError(e).code;
      }
      return 'ok';
    };
    const r = (follower: string) => ({
      leaderType: 'fake_leader',
      followerType: LITE_TYPE,
      rules: [{ leader: 'elbow_flex', follower, scale: 1, offset: 0 }],
    });
    expect(code(r('arm_left_elbow_flex'))).toBe('ok');
    expect(code(r('x'))).toBe('runtime.invalid_joint_map');
    expect(code(r('x.vel'))).toBe('runtime.invalid_joint_map');
    expect(code(r('lift_axis'))).toBe('runtime.invalid_joint_map');
    expect(code({ ...MOTION_ALL, motion: ['x', 'y'] })).toBe('runtime.invalid_joint_map');
    const noBase = litePlugin(arm, { base: false, lift: false });
    expect(code(MOTION_ALL, noBase)).toBe('runtime.invalid_joint_map');
    expect(code({ ...MOTION_ALL, motion: ARM_NAMES }, noBase)).toBe('ok');
    const m = compileJointMap(MOTION_ALL, null, f);
    expect(m.baseKeys).toEqual(['x.vel', 'y.vel', 'theta.vel']);
    expect(m.liftKey).toBe('lift_axis.height_mm');
    expect(m.jogKeys).toEqual(LITE_ARM_KEYS);
  });

  it('ML.7.plugin: plugin khai lift mà thiết bị thiếu homeLift/liftHomed → từ chối lúc connect', async () => {
    const s = setup();
    (s.arm as unknown as Record<string, unknown>)['liftHomed'] = undefined;
    const e = await err(s.rt.connect(followerReq), s.clock);
    expect(e.code).toBe('runtime.invalid_argument');
    expect(e.detail?.['field']).toBe('capabilities.lift');
  });

  it('ML.7.omni: động học 3 bánh trùng LeKiwi 0.6.1 (bước/s từng bit, vận tốc thân tới 1e-9)', () => {
    for (const f of fixtures) {
      const g = {
        ...LITE_BASE,
        wheelRadiusM: f.wheelRadiusM,
        baseRadiusM: f.baseRadiusM,
      };
      const raw = bodyToWheelRaw({ x: f.x, y: f.y, theta: f.theta }, g, f.maxRaw);
      expect(raw).toEqual(f.raw);
      const body = wheelRawToBody(raw, g);
      expect(Math.abs(body.x - f.body[0]!)).toBeLessThan(1e-9);
      expect(Math.abs(body.y - f.body[1]!)).toBeLessThan(1e-9);
      expect(Math.abs(body.theta - f.body[2]!)).toBeLessThan(1e-9);
    }
  });
});

describe('ML.7 nguồn lệnh UI, deadman, watchdog', () => {
  async function driving(o: Parameters<typeof setup>[0] = {}) {
    const s = setup(o);
    await connect(s, false);
    await s.clock.drive(s.rt.homeLift());
    await s.clock.drive(s.rt.startTeleop({ map: MOTION_ALL, fps: 30 }));
    await s.clock.runFor(100);
    return s;
  }

  it('ML.7.stop: stop() lúc đế đang chạy → lệnh đế cuối gửi xuống thiết bị là 0', async () => {
    const s = await driving();
    await hold(s, 'keyboard', { base: { x: 0.2, y: 0, theta: 0.5 } }, 600);
    expect(s.arm.column('x.vel').at(-1)).toBeCloseTo(0.2, 6);
    await s.clock.drive(s.rt.stop());
    await s.clock.runFor(300);
    const last = s.arm.sent.filter((e) => 'x.vel' in e.action).at(-1)!.action;
    expect([last['x.vel'], last['y.vel'], last['theta.vel']]).toEqual([0, 0, 0]);
  });

  it('ML.7.watchdog: giữ phím rồi mất keyup → sau 250 ms ba bánh về 0 qua dốc phanh, báo hal.base_watchdog', async () => {
    const s = await driving();
    await hold(s, 'keyboard', { base: { x: 0.2, y: 0, theta: 0 } }, 1000);
    const lastAt = s.clock.now() - 50;
    const xs = s.arm.column('x.vel');
    expect(xs.at(-1)).toBeCloseTo(0.2, 6);
    // Còn trong hạn: chưa phanh.
    await s.clock.runFor(150);
    expect(s.arm.column('x.vel').at(-1)).toBeCloseTo(0.2, 6);
    await s.clock.runFor(800);
    const after = s.arm.sent.filter((x) => x.t > lastAt + 260);
    expect(after.length).toBeGreaterThan(0);
    // Giảm đơn điệu, mỗi tick không quá linearAccel·dt (0,6 m/s² · 1/30 s).
    const tail = after.map((x) => x.action['x.vel']!);
    for (let i = 1; i < tail.length; i++) {
      expect(tail[i]!).toBeLessThanOrEqual(tail[i - 1]! + 1e-12);
      expect(tail[i - 1]! - tail[i]!).toBeLessThanOrEqual(0.6 / 30 + 1e-9);
    }
    expect(tail.at(-1)).toBe(0);
    const last = s.arm.sent.at(-1)!.action;
    expect(
      bodyToWheelRaw(
        { x: last['x.vel']!, y: last['y.vel']!, theta: last['theta.vel']! },
        LITE_BASE,
        3000,
      ),
    ).toEqual([0, 0, 0]);
    expect(errors(s, 'hal.base_watchdog')).toHaveLength(1);
    // Watchdog 200 ms của vòng nóng không trip (phiên vẫn teleop): hai watchdog tách nhau.
    expect(await s.rt.getState()).toBe('teleop');
  });

  it('ML.7.seq: số thứ tự cũ, hết hạn, t lệch quá watchdog → stale; seq không an toàn, ttl ngoài miền → invalid_argument và dừng', async () => {
    const s = await driving();
    const now = () => s.clock.timeOrigin + s.clock.now();
    const base = {
      source: 'keyboard' as const,
      deadman: true,
      ttlMs: 200,
      base: { x: 0.1, y: 0, theta: 0 },
    };
    expect(await s.clock.drive(s.rt.setMotionCommand({ ...base, seq: 5, t: now() }))).toEqual({
      accepted: true,
    });
    for (const c of [
      { ...base, seq: 5, t: now() },
      { ...base, seq: 4, t: now() },
      { ...base, seq: 6, t: now() - 300 },
      { ...base, seq: 7, t: now() + 400 },
    ]) {
      expect(await s.clock.drive(s.rt.setMotionCommand(c))).toEqual({
        accepted: false,
        code: 'runtime.motion_source_stale',
      });
    }
    for (const c of [
      { ...base, seq: 2 ** 53 },
      { ...base, seq: 1.5 },
      { ...base, seq: 9, ttlMs: 0 },
      { ...base, seq: 9, ttlMs: 251 },
      { ...base, seq: 9, base: { x: Number.NaN, y: 0, theta: 0 } },
      { ...base, seq: 9, joints: { 'x.vel': 1 } },
    ]) {
      const e = await err(s.rt.setMotionCommand({ ...c, t: now() }), s.clock);
      expect(e.code).toBe('runtime.invalid_argument');
    }
    expect((await s.rt.getMotion()).lastSeq).toEqual({ keyboard: 7 });
    expect((await s.rt.getMotion()).activeSource).toBeNull();
  });

  it('ML.7.conflict: hai nguồn cùng lái đế khác 0 → dừng đế, motion_source_conflict, baseLocked conflict; khác nhóm thì không', async () => {
    const s = await driving();
    await hold(s, 'keyboard', { base: { x: 0.2, y: 0, theta: 0 } }, 500);
    const acks: { accepted: boolean; code?: string }[] = [];
    for (let i = 0; i < 10; i++) {
      await s.clock.drive(s.send('keyboard', { base: { x: 0.2, y: 0, theta: 0 } }));
      acks.push(
        (await s.clock.drive(s.send('gamepad', { base: { x: -0.1, y: 0, theta: 0 } }))) as never,
      );
      await s.clock.runFor(50);
    }
    expect(acks[0]).toEqual({ accepted: false, code: 'runtime.motion_source_conflict' });
    expect(errors(s, 'runtime.motion_source_conflict')).toHaveLength(1);
    expect(s.motion.some((m) => m.baseLocked === 'conflict')).toBe(true);
    expect(s.arm.column('x.vel').at(-1)!).toBeLessThan(0.2 - 0.1);
    // Thả gamepad: bàn phím lái lại.
    await s.clock.drive(s.send('gamepad', { deadman: false }));
    await hold(s, 'keyboard', { base: { x: 0.2, y: 0, theta: 0 } }, 1000);
    expect(s.arm.column('x.vel').at(-1)).toBeCloseTo(0.2, 6);
    // Khác nhóm (gamepad jog một khớp, bàn phím lái đế): không xung đột, cả hai cùng chạy.
    const before = s.arm.column('arm_left_elbow_flex.pos').at(-1)!;
    for (let i = 0; i < 10; i++) {
      await s.clock.drive(s.send('keyboard', { base: { x: 0.2, y: 0, theta: 0 } }));
      const a = (await s.clock.drive(
        s.send('gamepad', { joints: { 'arm_left_elbow_flex.pos': 30 } }),
      )) as { accepted: boolean };
      expect(a.accepted).toBe(true);
      await s.clock.runFor(50);
    }
    expect(s.arm.column('arm_left_elbow_flex.pos').at(-1)!).toBeGreaterThan(before + 10);
    expect(s.arm.column('x.vel').at(-1)).toBeCloseTo(0.2, 6);
  });

  it('ML.7.estop: sau dừng khẩn/reset phím còn giữ → motion_locked, đế không chạy; nhả (false hoặc hết hạn) rồi bấm lại mới chạy', async () => {
    const s = await driving();
    // Phím giữ suốt lúc dừng khẩn, reset, về gốc lift, vào phiên mới.
    const key = autorepeat(s, 'keyboard', { base: { x: 0.2, y: 0, theta: 0 } });
    await s.clock.runFor(300);
    await s.clock.drive(s.rt.estop());
    await s.clock.drive(s.rt.reset());
    await s.clock.drive(s.rt.homeLift());
    await s.clock.drive(s.rt.startTeleop({ map: MOTION_ALL, fps: 30 }));
    const n = s.arm.sent.length;
    const from = key.acks.length;
    await s.clock.runFor(600);
    await key.stop();
    const acks = key.acks.slice(from);
    expect(acks.length).toBeGreaterThan(5);
    expect(acks.every((a) => a.code === 'runtime.motion_locked')).toBe(true);
    expect(s.arm.sent.slice(n).every((x) => x.action['x.vel'] === 0)).toBe(true);
    expect(s.motion.at(-1)!.baseLocked).toBe('estop_release');
    await s.clock.drive(s.send('keyboard', { deadman: false }));
    await hold(s, 'keyboard', { base: { x: 0.2, y: 0, theta: 0 } }, 800);
    expect(s.arm.column('x.vel').at(-1)).toBeCloseTo(0.2, 6);
    // Nhả bằng hết hạn: nguồn mất không làm kẹt.
    await s.clock.drive(s.rt.estop());
    await s.clock.drive(s.rt.reset());
    await s.clock.drive(s.rt.homeLift());
    await s.clock.drive(s.rt.startTeleop({ map: MOTION_ALL, fps: 30 }));
    await s.clock.runFor(400);
    const acks2 = await hold(s, 'keyboard', { base: { x: 0.2, y: 0, theta: 0 } }, 800);
    expect(acks2.every((a) => a.accepted)).toBe(true);
    expect(s.arm.column('x.vel').at(-1)).toBeCloseTo(0.2, 6);
  });

  it('ML.7.ceiling: lift lên quá mức đầu → trần hạ, đế giảm dần theo gia tốc mức mới; trần theo max(độ cao, đích)', async () => {
    const s = await driving();
    // 0,25 m/s: dưới trần mức thấp (0,3) và dưới bão hoà bánh (3000 bước/s).
    await hold(s, 'keyboard', { base: { x: 0.25, y: 0, theta: 0 } }, 1000);
    expect(s.arm.column('x.vel').at(-1)).toBeCloseTo(0.25, 6);
    await hold(s, 'keyboard', { base: { x: 0.25, y: 0, theta: 0 }, liftMmPerS: 150 }, 3000);
    const xs = s.arm.sent.map((x) => x.action['x.vel']!);
    for (let i = 1; i < xs.length; i++)
      expect(xs[i - 1]! - xs[i]!).toBeLessThanOrEqual(0.3 / 30 + 1e-9);
    expect(xs.at(-1)).toBeCloseTo(0.15, 6);
    // Đích lift vượt 200 trước độ cao đọc: lúc trần hạ, độ cao đọc vẫn ≤ 200.
    const firstLow = s.arm.sent.findIndex(
      (x, i) => i > 0 && x.action['x.vel']! < 0.25 - 1e-9 && xs[i - 1]! >= 0.25 - 1e-9,
    );
    expect(s.arm.sent[firstLow]!.action['lift_axis.height_mm']!).toBeGreaterThan(200);
    expect(s.motion.at(-1)!.ceiling).toEqual({ linearMps: 0.15, angularDps: 45 });
  });

  it('ML.7.saturation: bánh bão hoà → co tỉ lệ cả thân (giữ tỉ lệ x:θ), không cắt riêng bánh', async () => {
    const s = await driving({ base: { ...LITE_BASE, maxWheelRaw: 500 } });
    await hold(s, 'keyboard', { base: { x: 0.2, y: 0, theta: 60 } }, 2000);
    const a = s.arm.sent.at(-1)!.action;
    const raw = bodyToWheelRaw(
      { x: a['x.vel']!, y: a['y.vel']!, theta: a['theta.vel']! },
      LITE_BASE,
      1e9,
    );
    expect(Math.max(...raw.map(Math.abs))).toBeLessThanOrEqual(501);
    expect(Math.max(...raw.map(Math.abs))).toBeGreaterThan(480);
    expect(a['theta.vel']! / a['x.vel']!).toBeCloseTo(300, 6);
  });

  it('ML.7.height: số đọc độ cao rác phía thấp → khoá lift_height; số đọc cũ → không dựng đích lift mới', async () => {
    const s = await driving();
    s.arm.height = -500;
    await hold(s, 'keyboard', { base: { x: 0.2, y: 0, theta: 0 } }, 150);
    expect(s.motion.some((m) => m.baseLocked === 'lift_height')).toBe(true);
    expect(s.arm.sent.at(-1)!.action['x.vel'] ?? 0).toBeLessThan(0.2);

    const t = await driving();
    t.arm.dropHeight = true;
    await hold(t, 'keyboard', { liftMmPerS: 100 }, 400);
    const liftSends = () => t.arm.sent.filter((e) => 'lift_axis.height_mm' in e.action).length;
    const n = liftSends();
    await hold(t, 'keyboard', { liftMmPerS: 100 }, 400);
    expect(liftSends()).toBe(n);
  });

  it('ML.7.locked: lift chưa về gốc → đế khoá lift_not_homed, lift không gửi; không khai base → trục đế không bao giờ gửi', async () => {
    const s = setup();
    await connect(s, false);
    await s.clock.drive(s.rt.startTeleop({ map: MOTION_ALL, fps: 30 }));
    await hold(s, 'keyboard', { base: { x: 0.2, y: 0, theta: 0 }, liftMmPerS: 100 }, 600);
    expect(s.arm.column('x.vel').every((v) => v === 0)).toBe(true);
    expect(sentKeys(s.arm).has('lift_axis.height_mm')).toBe(false);
    expect(s.arm.liftRejected).toBe(0);
    const st = await s.rt.getMotion();
    expect(st.baseLocked).toBe('lift_not_homed');
    expect(st.lift).toBe('not_homed');

    const n = setup({ base: false });
    await connect(n, false);
    await n.clock.drive(n.rt.homeLift());
    const map = { ...MOTION_ALL, motion: [...ARM_NAMES, 'lift_axis'] };
    await n.clock.drive(n.rt.startTeleop({ map, fps: 30 }));
    await hold(n, 'keyboard', { base: { x: 0.2, y: 0, theta: 0 } }, 300);
    expect(sentKeys(n.arm).has('x.vel')).toBe(false);
    expect((await n.rt.getMotion()).baseLocked).toBe('no_base');
  });

  it('ML.7.lift_home: về gốc kẹt → hal.lift_homing_timeout; không khai lift → invalid_argument', async () => {
    const s = setup({ homingMs: Infinity });
    await connect(s, false);
    const e = await err(s.rt.homeLift(), s.clock);
    expect(e.code).toBe('hal.lift_homing_timeout');
    expect((await s.rt.getMotion()).lift).toBe('not_homed');
    const n = setup({ lift: false });
    await connect(n, false);
    expect((await err(n.rt.homeLift(), n.clock)).code).toBe('runtime.invalid_argument');
    expect((await n.rt.getMotion()).lift).toBe('locked');
  });

  it('ML.7.lift_home_hang: về gốc giữa teleop mà thiết bị treo → không watchdog lúc tạm dừng; quá homingTimeoutMs + 1 s thì phiên lỗi hal.lift_homing_timeout (báo một lần)', async () => {
    const s = setup({ homingMs: Infinity });
    await connect(s, false);
    await s.clock.drive(s.rt.startTeleop({ map: MOTION_ALL, fps: 30 }));
    await s.clock.runFor(300);
    const t0 = s.clock.now();
    const e = await err(s.rt.homeLift(), s.clock);
    expect(e.code).toBe('hal.lift_homing_timeout');
    expect(e.detail?.['paused']).toBe(true);
    const at = s.clock.now() - t0;
    expect(at).toBeGreaterThanOrEqual(LITE_LIFT.homingTimeoutMs + 1000);
    expect(at).toBeLessThan(LITE_LIFT.homingTimeoutMs + 1100);
    expect(await s.rt.getState()).toBe('fault');
    expect(errors(s, 'hal.lift_homing_timeout')).toHaveLength(1);
    expect(errors(s, 'runtime.watchdog')).toHaveLength(0);
  });

  it('ML.7.config: jog thiếu jogUnitsPerS, resendMs > watchdog/3, phím trùng → invalid_argument, giữ cấu hình cũ', async () => {
    const s = setup();
    const c = await s.rt.getMotionConfig();
    for (const bad of [
      {
        ...c,
        jog: [{ key: 'i', joint: 'arm_left_elbow_flex.pos', direction: 1 as const }],
        jogUnitsPerS: undefined,
      },
      { ...c, resendMs: 90 },
      { ...c, keymap: { ...c.keymap, left: 'w' } },
    ]) {
      const e = await err(s.rt.setMotionConfig(bad as never), s.clock);
      expect(e.code).toBe('runtime.invalid_argument');
    }
    expect(await s.rt.getMotionConfig()).toEqual(c);
    await s.clock.drive(s.rt.setMotionConfig({ ...c, resendMs: 80 }));
    expect((await s.rt.getMotionConfig()).resendMs).toBe(80);
  });
});

describe('ML.8 teleop', () => {
  for (const mode of ['left', 'right', 'mirror'] as const) {
    it(`ML.8.one_leader.${mode}: 60 s ở 30 Hz không lỡ hạn; tay không được lái giữ vị trí đọc sau configure`, async () => {
      const s = setup();
      await connect(s);
      await s.clock.drive(s.rt.homeLift());
      await s.clock.drive(s.rt.startTeleop({ map: oneLeader(mode), fps: 30 }));
      await s.clock.runFor(60_000);
      const ticks = s.events['runtime.tick'].map((e) => e.payload);
      expect(ticks.length).toBeGreaterThanOrEqual(59);
      expect(ticks.reduce((n, t) => n + (t.missedDeadlines ?? 0), 0)).toBe(0);
      expect(ticks.slice(1).every((t) => Math.abs(t.hz - 30) < 0.5)).toBe(true);
      expect(await s.rt.getState()).toBe('teleop');
      const keys = sentKeys(s.arm);
      const idle = mode === 'left' ? 'right' : mode === 'right' ? 'left' : null;
      if (idle) for (const m of LITE_ARM) expect(keys.has(`arm_${idle}_${m}.pos`)).toBe(false);
      const last = s.arm.sent.at(-1)!.action;
      const lp = s.leader.regs
        ? s.events['runtime.joints'].filter((e) => e.payload.role === 'leader').at(-1)!.payload
            .values
        : {};
      if (mode === 'mirror') {
        // Đối xứng: pan và wrist_roll đổi dấu ở tay phải, khớp khác cùng dấu.
        expect(last['arm_right_shoulder_pan.pos']).toBeCloseTo(
          -last['arm_left_shoulder_pan.pos']!,
          6,
        );
        expect(last['arm_right_wrist_roll.pos']).toBeCloseTo(-last['arm_left_wrist_roll.pos']!, 6);
        expect(last['arm_right_elbow_flex.pos']).toBeCloseTo(last['arm_left_elbow_flex.pos']!, 6);
      }
      expect(Object.keys(lp).length).toBeGreaterThan(0);
      // Đế được gửi 0 (motion có đế nhưng không ai giữ phím), lift giữ độ cao.
      expect(s.arm.column('x.vel').every((v) => v === 0)).toBe(true);
    });
  }

  it('ML.8.no_leader: bộ cơ bản không leader, jog khớp tay qua giới hạn mềm và bước tối đa', async () => {
    const s = setup();
    await connect(s, false);
    await s.clock.drive(s.rt.homeLift());
    await s.clock.drive(s.rt.startTeleop({ map: MOTION_ALL, fps: 30 }));
    await hold(s, 'keyboard', { joints: { 'arm_left_elbow_flex.pos': 1000 } }, 2000);
    const col = s.arm.column('arm_left_elbow_flex.pos');
    for (let i = 1; i < col.length; i++)
      expect(Math.abs(col[i]! - col[i - 1]!)).toBeLessThanOrEqual(5 + 1e-9);
    expect(Math.max(...col)).toBeLessThanOrEqual(90);
    // Thả phím: giữ đích.
    await s.clock.drive(s.send('keyboard', { deadman: false }));
    const at = s.arm.column('arm_left_elbow_flex.pos').at(-1)!;
    await s.clock.runFor(500);
    expect(s.arm.column('arm_left_elbow_flex.pos').at(-1)).toBeCloseTo(at, 9);
    expect((await s.rt.getMotion()).jogging).toEqual([]);
  });

  it('ML.8.two_leaders: mỗi leader một tay; dùng chung cổng bị từ chối; leader thứ hai rớt → tay phải giữ, phiên chạy tiếp', async () => {
    const s = setup();
    await connect(s);
    await s.clock.drive(
      s.rt.connectSecondLeader({
        type: 'fake_leader',
        buses: { main: { kind: 'fake' } },
        calibration: structuredClone(s.second.regs),
      }),
    );
    expect(await s.rt.getSecondLeader()).toMatchObject({ role: 'leader', type: 'fake_leader' });
    const map: JointMap = {
      leaderType: 'fake_leader',
      followerType: LITE_TYPE,
      rules: LITE_ARM.flatMap((m) => [
        { leader: m, follower: `arm_left_${m}`, scale: 1, offset: 0 },
        {
          leader: m,
          follower: `arm_right_${m}`,
          scale: 1,
          offset: 0,
          leaderArm: 'second' as const,
        },
      ]),
    };
    await s.clock.drive(s.rt.homeLift());
    await s.clock.drive(s.rt.startTeleop({ map, fps: 30 }));
    await s.clock.runFor(3000);
    const last = s.arm.sent.at(-1)!.action;
    expect(last['arm_left_elbow_flex.pos']).not.toBeCloseTo(last['arm_right_elbow_flex.pos']!, 1);
    expect((await err(s.rt.disconnectSecondLeader(), s.clock)).code).toBe('runtime.busy');
    s.second.unplug('error');
    await s.clock.runFor(2000);
    expect(await s.rt.getState()).toBe('teleop');
    expect(
      s.events['runtime.error'].some((e) => e.payload.detail?.['role'] === 'second_leader'),
    ).toBe(true);
    const right = s.arm.sent.slice(-20).map((x) => x.action['arm_right_elbow_flex.pos']);
    expect(right.every((v) => v === undefined)).toBe(true);
    const left = s.arm.sent.slice(-20).map((x) => x.action['arm_left_elbow_flex.pos']);
    expect(new Set(left).size).toBeGreaterThan(1);
    // Dừng khẩn gồm cả leader thứ hai: leader đã rút không xác nhận được → fault, báo đúng tên.
    await s.clock.drive(s.rt.estop());
    expect(await s.rt.getState()).toBe('fault');
    const inc = errors(s, 'runtime.estop_incomplete').at(-1)!.payload;
    expect(String(inc.detail?.['roles'])).toBe('second_leader');
  });

  it('ML.8.second_port: leader thứ hai trỏ cùng cổng thật với tay đã nối → invalid_argument field=buses', async () => {
    const s = setup();
    await s.clock.drive(
      s.rt.connect({
        role: 'leader',
        type: 'fake_leader',
        buses: { main: { kind: 'webserial', portIndex: 2 } },
      }),
    );
    const e = await err(
      s.rt.connectSecondLeader({
        type: 'fake_leader',
        buses: { main: { kind: 'webserial', portIndex: 2 } },
        calibration: structuredClone(s.second.regs),
      }),
      s.clock,
    );
    expect(e.code).toBe('runtime.invalid_argument');
    expect(e.detail?.['field']).toBe('buses');
  });
});

describe('ML.9 ghi dataset 16 chiều', () => {
  async function opened(s: Setup) {
    await s.clock.drive(s.rt.openDataset({ repoId: 'lab/m1lite', fps: 30, cameras: [] }));
  }

  it('ML.9.block: lift mở chưa về gốc → startRecord bị runtime chặn hal.lift_not_homed; lift khoá (không khai lift) ghi được, cột lift = 0', async () => {
    const s = setup();
    await connect(s);
    await opened(s);
    await s.clock.drive(s.rt.startTeleop({ map: oneLeader('left'), fps: 30 }));
    const e = await err(s.rt.startRecord({ task: 't' }), s.clock);
    expect(e.code).toBe('hal.lift_not_homed');
    expect(await s.rt.getState()).toBe('teleop');

    const n = setup({ lift: false });
    await connect(n);
    await opened(n);
    await n.clock.drive(n.rt.startTeleop({ map: oneLeader('left', false), fps: 30 }));
    await n.clock.drive(n.rt.startRecord({ task: 't' }));
    await n.clock.runFor(1000);
    await n.clock.drive(n.rt.stopRecord());
    const ep = n.recorder.episodes.at(-1)!;
    expect(ep.samples.length).toBeGreaterThan(20);
    const i = LITE_KEYS.indexOf('lift_axis.height_mm');
    expect(ep.samples.every((x) => x.action[i] === 0 && x.state[i] === 0)).toBe(true);
  });

  it('ML.9.action16: action và state đủ 16 chiều; tay không lái = vị trí sau configure, đế 0, lift = đích đã gửi; dốc lift ≤ bước', async () => {
    const s = setup();
    await connect(s);
    await opened(s);
    await s.clock.drive(s.rt.homeLift());
    await s.clock.drive(s.rt.startTeleop({ map: oneLeader('left'), fps: 30 }));
    await s.clock.runFor(300);
    await s.clock.drive(s.rt.startRecord({ task: 'gắp' }));
    await hold(s, 'keyboard', { liftMmPerS: 600 }, 1500);
    await s.clock.drive(s.rt.stopRecord());
    const ep = s.recorder.episodes.at(-1)!;
    expect(ep.samples.length).toBeGreaterThan(40);
    const col = (k: string) => ep.samples.map((x) => x.action[LITE_KEYS.indexOf(k)]!);
    for (const x of ep.samples) {
      expect(x.action).toHaveLength(16);
      expect(x.state).toHaveLength(16);
      expect([...x.action].every(Number.isFinite)).toBe(true);
    }
    expect(new Set(col('arm_right_elbow_flex.pos')).size).toBe(1);
    expect(col('x.vel').every((v) => v === 0)).toBe(true);
    const lift = col('lift_axis.height_mm');
    expect(Math.max(...lift)).toBeGreaterThan(30);
    const sentLift = s.arm.column('lift_axis.height_mm');
    for (let i = 1; i < sentLift.length; i++)
      expect(Math.abs(sentLift[i]! - sentLift[i - 1]!)).toBeLessThanOrEqual(5 + 1e-9);
    const meta = lerobotDatasetMeta({
      repoId: 'lab/m1lite',
      fps: 30,
      follower: litePlugin(s.arm),
      cameras: [],
    });
    expect(meta.robotType).toBe(LITE_TYPE);
    expect(meta.features['action']!.names).toEqual(LITE_KEYS);
  });

  it('ML.9.lost_home: lift mất gốc giữa episode → bỏ episode hal.lift_not_homed, lift không gửi nữa', async () => {
    const s = setup();
    await connect(s);
    await opened(s);
    await s.clock.drive(s.rt.homeLift());
    await s.clock.drive(s.rt.startTeleop({ map: oneLeader('left'), fps: 30 }));
    await s.clock.drive(s.rt.startRecord({ task: 't' }));
    await s.clock.runFor(500);
    s.arm.homed = false;
    await s.clock.runFor(200);
    expect(await s.rt.getState()).toBe('teleop');
    expect(errors(s, 'hal.lift_not_homed').length).toBeGreaterThan(0);
    expect(s.arm.liftRejected).toBe(0);
  });
});

/** Policy kịch bản: đầu ra tay = state + 1, đế và lift luôn lớn (model "muốn" chạy xe, nâng lift). */
class GreedyPolicy implements PolicyRuntime {
  readonly kind = 'fake' as const;
  private readonly s: PolicySpec = {
    policyType: 'act',
    stateNames: LITE_KEYS,
    actionNames: LITE_KEYS,
    cameras: [],
    chunkSize: 10,
    nActionSteps: 10,
    fps: 30,
    needsTask: false,
  };
  constructor(private readonly clock: VirtualClock) {}
  load(): Promise<PolicySpec> {
    return Promise.resolve(this.s);
  }
  spec(): PolicySpec {
    return this.s;
  }
  async infer(obs: Observation): Promise<ActionChunk> {
    await this.clock.sleepUntil(this.clock.now() + 5);
    const dim = LITE_KEYS.length;
    const actions = new Float32Array(10 * dim);
    for (let i = 0; i < 10; i++)
      for (let j = 0; j < dim; j++) actions[i * dim + j] = j < 12 ? (obs.state[j] ?? 0) + 1 : 500;
    return { tick: obs.tick, steps: 10, actionDim: dim, actions, inferenceMs: 5 };
  }
  reset(): Promise<void> {
    return Promise.resolve();
  }
  dispose(): Promise<void> {
    return Promise.resolve();
  }
}

/** Bản "bridge" có `onConnectionChange` như `RemotePolicyRuntime`; bản cục bộ thì không. */
function greedy(clock: VirtualClock, bridge: boolean): PolicyRuntime {
  const p = new GreedyPolicy(clock);
  return bridge ? Object.assign(p, { onConnectionChange: () => () => undefined }) : p;
}

/**
 * Về gốc lift rồi nâng lên độ cao khác 0 (teleop, phím lift), dừng teleop; trả độ cao đọc và số lệnh đã gửi tới lúc đó.
 * Không nâng thì "lift giữ" và "lift về 0" cho cùng một cột lệnh: test không phân biệt được.
 */
async function raiseLift(s: Setup): Promise<{ h0: number; mark: number }> {
  await s.clock.drive(s.rt.homeLift());
  await s.clock.drive(s.rt.startTeleop({ map: MOTION_ALL, fps: 30 }));
  await hold(s, 'keyboard', { liftMmPerS: 150 }, 1000);
  await s.clock.drive(s.send('keyboard', { deadman: false }));
  await s.clock.runFor(1000);
  await s.clock.drive(s.rt.stop());
  await s.clock.runFor(500);
  const h0 = s.arm.height;
  expect(h0).toBeGreaterThan(100);
  return { h0, mark: s.arm.sent.length };
}

const liftAfter = (s: Setup, mark: number) =>
  s.arm.sent
    .slice(mark)
    .filter((x) => 'lift_axis.height_mm' in x.action)
    .map((x) => x.action['lift_axis.height_mm']!);

describe('ML.13 nguồn policy: đế 0, lift giữ', () => {
  for (const kind of ['local', 'bridge'] as const) {
    it(`ML.13.${kind}: lift đang ở độ cao khác 0, model xuất đế/lift lớn → gửi đế 0, lift = độ cao lúc vào; setMotionCommand bị bỏ, baseLocked policy`, async () => {
      const s = setup();
      await connect(s, false);
      const { h0, mark } = await raiseLift(s);
      await s.clock.drive(s.rt.startPolicyRollout({ policy: greedy(s.clock, kind === 'bridge') }));
      const acks = await hold(
        s,
        'keyboard',
        { base: { x: 0.2, y: 0, theta: 0 }, liftMmPerS: 150 },
        1500,
      );
      expect(acks.every((a) => !a.accepted)).toBe(true);
      expect(await s.rt.getState()).toBe('rollout');
      for (const k of ['x.vel', 'y.vel', 'theta.vel'])
        expect(s.arm.column(k).every((v) => v === 0)).toBe(true);
      const lift = liftAfter(s, mark);
      expect(lift.length).toBeGreaterThan(30);
      expect(lift.every((v) => Math.abs(v - h0) < 1e-9)).toBe(true);
      expect(Math.abs(s.arm.height - h0)).toBeLessThan(1e-9);
      expect(s.arm.column('arm_left_elbow_flex.pos').length).toBeGreaterThan(30);
      expect((await s.rt.getMotion()).baseLocked).toBe('policy');
      expect(s.arm.pose).toEqual({ x: 0, y: 0, theta: 0 });
    });
  }

  it('ML.13.not_homed: lift mở chưa về gốc → startPolicyRollout báo hal.lift_not_homed, không vào rollout', async () => {
    const s = setup();
    await connect(s, false);
    const e = await err(s.rt.startPolicyRollout({ policy: greedy(s.clock, false) }), s.clock);
    expect(e.code).toBe('hal.lift_not_homed');
    expect(await s.rt.getState()).toBe('idle');
  });

  it('ML.13.locked: lift khoá (không khai lift) → policy 16 chiều chạy, state lift = 0, không lỗi', async () => {
    const s = setup({ lift: false });
    await connect(s, false);
    await s.clock.drive(s.rt.startPolicyRollout({ policy: greedy(s.clock, false) }));
    await s.clock.runFor(1500);
    expect(await s.rt.getState()).toBe('rollout');
    expect(s.events['runtime.error']).toEqual([]);
    expect(s.arm.column('arm_left_elbow_flex.pos').length).toBeGreaterThan(30);
  });

  it('ML.13.state_invalid: giữa rollout mất số đọc lift → dừng với policy.state_invalid nêu khoá, không chờ policy.timeout', async () => {
    const s = setup();
    await connect(s, false);
    await raiseLift(s);
    await s.clock.drive(s.rt.startPolicyRollout({ policy: greedy(s.clock, false) }));
    await s.clock.runFor(500);
    expect(await s.rt.getState()).toBe('rollout');
    s.arm.dropHeight = true;
    await s.clock.runFor(1000);
    const bad = errors(s, 'policy.state_invalid');
    expect(bad.length).toBeGreaterThan(0);
    expect(bad[0]!.payload.detail?.['key']).toBe('lift_axis.height_mm');
    expect(errors(s, 'policy.timeout')).toEqual([]);
    expect(await s.rt.getState()).not.toBe('rollout');
  });

  it('ML.13.source: nguồn action bất kỳ (startSourceRollout) có .vel/.height_mm → bị bỏ, lift giữ độ cao khác 0', async () => {
    const s = setup();
    await connect(s, false);
    const { h0, mark } = await raiseLift(s);
    await s.clock.drive(
      s.rt.startSourceRollout({
        fps: 30,
        source: ({ follower }) => ({
          ...Object.fromEntries(LITE_ARM_KEYS.map((k) => [k, (follower?.[k] ?? 0) + 1])),
          'x.vel': 1,
          'y.vel': 1,
          'theta.vel': 90,
          'lift_axis.height_mm': 400,
        }),
      }),
    );
    await s.clock.runFor(1000);
    expect(
      s.arm
        .column('x.vel')
        .slice(-20)
        .every((v) => v === 0),
    ).toBe(true);
    const lift = liftAfter(s, mark);
    expect(lift.length).toBeGreaterThan(20);
    expect(lift.every((v) => Math.abs(v - h0) < 1e-9)).toBe(true);
  });
});
