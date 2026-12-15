// SPDX-License-Identifier: Apache-2.0
// TM.9 (PLAN 3.15, lane m1-runtime bước a): runtime với tay kiểu M1 theo hợp đồng `contracts/m1`, trên plugin giả
// (`@faibotic/runtime/testing` `fakeM1Plugin`): `RuntimeDeviceApi` đủ 4 hàm; teleop bảng ghép một phần, khớp ngoài
// bảng và khớp khoá không nhận lệnh; `commandBounds` giao `JointSpec.limits` thay biên calibration; lỗi thiết bị
// tự chốt vào `fault` trong 1 tick, `reset` gọi `clearFault` sau `resume`; dừng khẩn báo đủ 20 servo; từ chối plugin
// khai trường runtime chưa hỗ trợ. TM.10 (phần làm được bằng plugin giả): 60 s ở 30 Hz không lỡ hạn.
import type { ArmConnectRequest, ContractError, JointMap } from '@faibotic/contracts';
import { FEETECH_ERROR_BIT } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import {
  Runtime,
  SafetyFilter,
  VirtualClock,
  toContractError,
  type RuntimeDeps,
} from '../src/index.ts';
import {
  FAKE_M1_FORMAT,
  FAKE_M1_JOINT_SPECS,
  FAKE_M1_JOINTS,
  FAKE_M1_LIMITS,
  FAKE_M1_SERVOS,
  FAKE_M1_TYPE,
  FakeM1Arm,
  FakeM1Procedure,
  fakeM1Calibration,
  fakeM1Plugin,
} from '../src/testing/index.ts';
import {
  FakeArm,
  FakeProcedure,
  JOINTS,
  MAP,
  MOTORS,
  connectArm,
  fakePlugin,
  harness,
  testNormalizer,
  type EventLog,
} from './fakes.ts';

const LEFT = ['pan', 'shoulder', 'elbow', 'wrist_flex', 'wrist_roll', 'gripper'] as const;
const SO = MOTORS;

/** Bảng tay trái: leader SO-101 giả lái 6 khớp tay trái của M1. */
const LEFT_MAP: JointMap = {
  leaderType: 'fake_leader',
  followerType: FAKE_M1_TYPE,
  rules: SO.map((m, i) => ({ leader: m, follower: `left_${LEFT[i]!}`, scale: 1, offset: 0 })),
};

/** Bảng đối xứng: một khớp leader lái khớp cùng tên của hai tay (12 khớp; lift không bao giờ có trong bảng). */
const SYM_MAP: JointMap = {
  leaderType: 'fake_leader',
  followerType: FAKE_M1_TYPE,
  rules: SO.flatMap((m, i) => [
    { leader: m, follower: `left_${LEFT[i]!}`, scale: 1, offset: 0 },
    {
      leader: m,
      follower: `right_${LEFT[i]!}`,
      scale: m === 'gripper' ? 1 : -1,
      offset: m === 'gripper' ? 0 : 0,
    },
  ]),
};

/** Người cầm leader: chậm, trong biên. */
function human(t: number): Record<string, number> {
  return Object.fromEntries(
    SO.map((m, i) => [
      `${m}.pos`,
      m === 'gripper' ? 50 + 30 * Math.sin(t / 900 + i) : 40 * Math.sin(t / 1300 + i),
    ]),
  );
}

/** Lắc mạnh: vượt mọi biên. */
function wild(t: number): Record<string, number> {
  return Object.fromEntries(SO.map((m, i) => [`${m}.pos`, 250 * Math.sin(t / 400 + i)]));
}

interface Setup {
  clock: VirtualClock;
  rt: Runtime;
  m1: FakeM1Arm;
  proc: FakeM1Procedure;
  leader: FakeArm;
  events: EventLog;
  req: (role: 'leader' | 'follower') => ArmConnectRequest;
}

function setup(
  o: {
    trajectory?: (t: number) => Record<string, number>;
    patch?: Partial<Record<string, unknown>>;
    m1?: (a: FakeM1Arm) => void;
    timerLatency?: (at: number) => number;
  } = {},
): Setup {
  const clock = new VirtualClock(o.timerLatency ? { timerLatency: o.timerLatency } : {});
  const leader = new FakeArm({
    clock,
    role: 'leader',
    seed: 11,
    trajectory: o.trajectory ?? human,
  });
  const lproc = new FakeProcedure(clock);
  const m1 = new FakeM1Arm({ clock });
  o.m1?.(m1);
  const proc = new FakeM1Procedure(clock);
  const events: EventLog = {
    'runtime.state': [],
    'runtime.tick': [],
    'runtime.joints': [],
    'runtime.error': [],
    'runtime.calibration.range': [],
    'runtime.record': [],
    'runtime.servo': [],
  };
  const deps: RuntimeDeps = {
    clock,
    plugins: {
      fake_leader: fakePlugin('fake_leader', leader, lproc),
      [FAKE_M1_TYPE]: fakeM1Plugin(m1, proc, o.patch),
    },
    openTransports: () => Promise.resolve({ transports: {} }),
    emit: (event, payload) => {
      (events[event] as { t: number; payload: unknown }[]).push({ t: clock.now(), payload });
    },
    createNormalizer: testNormalizer,
  };
  const req = (role: 'leader' | 'follower'): ArmConnectRequest => ({
    role,
    type: role === 'leader' ? 'fake_leader' : FAKE_M1_TYPE,
    buses: { main: { kind: 'fake' } },
  });
  return { clock, rt: new Runtime(deps), m1, proc, leader, events, req };
}

/** Kết nối hai tay, leader dùng calibration trên servo, M1 dùng bản định dạng riêng. */
async function ready(s: Setup): Promise<void> {
  await s.clock.drive(s.rt.connect(s.req('leader')));
  await s.clock.drive(
    s.rt.useCalibration({ role: 'leader', calibration: structuredClone(s.leader.regs) }),
  );
  await s.clock.drive(s.rt.connect(s.req('follower')));
  await s.clock.drive(
    s.rt.useDeviceCalibration({ role: 'follower', calibration: fakeM1Calibration() }),
  );
}

async function err(p: Promise<unknown>, clock: VirtualClock): Promise<ContractError> {
  try {
    await clock.drive(p);
  } catch (e) {
    return toContractError(e);
  }
  throw new Error('không ném');
}

const torqueOnWrites = (m1: FakeM1Arm, servo: string) =>
  m1.writes.filter((w) => w.servo === servo && w.reg === 'Torque_Enable' && w.value === 1).length;
const goalWrites = (m1: FakeM1Arm, servo: string) =>
  m1.writes.filter((w) => w.servo === servo && w.reg === 'Goal_Position').length;

describe('TM.9 RuntimeDeviceApi', () => {
  it('TM.9.api.describe: chưa kết nối null; kết nối rồi trả 13 khớp, 3 servo phụ, calibrationFormat; bản chép JSON', async () => {
    const s = setup();
    expect(await s.rt.describeArm('follower')).toBeNull();
    await s.clock.drive(s.rt.connect(s.req('follower')));
    const d = (await s.rt.describeArm('follower'))!;
    expect(d.type).toBe(FAKE_M1_TYPE);
    expect(d.role).toBe('follower');
    expect(d.joints.map((j) => j.name)).toEqual(FAKE_M1_JOINTS);
    expect(d.auxServos.map((a) => a.name)).toEqual(['wheel_0', 'wheel_1', 'wheel_2']);
    expect(d.capabilities.calibrationFormat).toBe(FAKE_M1_FORMAT);
    expect(d.joints.find((j) => j.name === 'lift')?.locked).toBe(true);
    expect(structuredClone(d)).toEqual(d);
    (d.joints[0] as { name: string }).name = 'x';
    expect((await s.rt.describeArm('follower'))!.joints[0]!.name).toBe('left_pan');
  });

  it('TM.9.api.use_get: dùng bản hợp lệ → calibrated, get trả bản chép; chưa có/chưa kết nối → null', async () => {
    const s = setup();
    expect(await s.rt.getDeviceCalibration('follower')).toBeNull();
    await s.clock.drive(s.rt.connect(s.req('follower')));
    expect(s.rt.armInfo('follower')!.calibrated).toBe(false);
    expect(await s.rt.getDeviceCalibration('follower')).toBeNull();
    const doc = fakeM1Calibration();
    await s.clock.drive(s.rt.useDeviceCalibration({ role: 'follower', calibration: doc }));
    expect(s.rt.armInfo('follower')!.calibrated).toBe(true);
    const got = (await s.rt.getDeviceCalibration('follower'))!;
    expect(got).toEqual(doc);
    (got.servos as Record<string, unknown>)['left_pan'] = {};
    expect((await s.rt.getDeviceCalibration('follower'))!).toEqual(doc);
  });

  for (const withValidate of [true, false]) {
    it(`TM.9.api.use_reject: sai format, robotType, số không hữu hạn → runtime.invalid_argument field=calibration, không chạm thiết bị, giữ bản cũ${withValidate ? '' : ' (quy trình không có validateDevice)'}`, async () => {
      const s = setup();
      if (!withValidate)
        (s.proc as unknown as Record<string, unknown>)['validateDevice'] = undefined;
      await s.clock.drive(s.rt.connect(s.req('follower')));
      const good = fakeM1Calibration();
      await s.clock.drive(s.rt.useDeviceCalibration({ role: 'follower', calibration: good }));
      const bads = [
        { ...good, format: 'faibot-m1-calibration/2' },
        { ...good, robotType: 'so101_follower' },
        { ...good, servos: { ...good.servos, left_pan: { zero: Number.NaN, sign: 1 } } },
        { ...good, servos: 'x' as unknown as typeof good.servos },
      ];
      const calls = s.m1.useDeviceCalls;
      for (const calibration of bads) {
        const before = s.m1.doc;
        s.m1.doc = null; // nếu runtime chạm thiết bị thì bản của thiết bị đổi
        const e = await err(s.rt.useDeviceCalibration({ role: 'follower', calibration }), s.clock);
        expect(e.code).toBe('runtime.invalid_argument');
        expect(e.detail?.['field']).toBe('calibration');
        expect(s.m1.doc).toBeNull();
        s.m1.doc = before;
        expect(await s.rt.getDeviceCalibration('follower')).toEqual(good);
      }
      expect(s.m1.useDeviceCalls).toBe(calls);
    });
  }

  it('TM.9.api.use_hal_invalid: HAL ném hal.calibration_invalid → runtime.invalid_argument field=calibration (LOG-GD0 (c)); mismatch giữ mã', async () => {
    const s = setup();
    await s.clock.drive(s.rt.connect(s.req('follower')));
    const good = fakeM1Calibration();
    await s.clock.drive(s.rt.useDeviceCalibration({ role: 'follower', calibration: good }));
    const servos = { ...good.servos };
    delete (servos as Record<string, unknown>)['left_elbow_b'];
    const e = await err(
      s.rt.useDeviceCalibration({ role: 'follower', calibration: { ...good, servos } }),
      s.clock,
    );
    expect(e.code).toBe('runtime.invalid_argument');
    expect(e.detail?.['field']).toBe('calibration');
    expect(e.detail?.['motor']).toBe('left_elbow_b');
    s.m1.mismatch = true;
    const m = await err(
      s.rt.useDeviceCalibration({ role: 'follower', calibration: good }),
      s.clock,
    );
    expect(m.code).toBe('hal.calibration_mismatch');
    expect(await s.rt.getDeviceCalibration('follower')).toEqual(good);
    expect(s.rt.armInfo('follower')!.calibrated).toBe(true);
  });

  it('TM.9.api.wrong_kind: hàm LeRobot với tay định dạng riêng và hàm thiết bị với tay LeRobot → invalid_argument field=calibration', async () => {
    const s = setup();
    await ready(s);
    const lerobot = structuredClone(s.leader.regs);
    for (const call of [
      () => s.rt.useCalibration({ role: 'follower', calibration: lerobot }),
      () => s.rt.applyCalibration({ role: 'follower', calibration: lerobot }),
      () => s.rt.finishCalibration('follower'),
      () => s.rt.useDeviceCalibration({ role: 'leader', calibration: fakeM1Calibration() }),
      () => s.rt.finishDeviceCalibration('leader'),
    ]) {
      const e = await err(call(), s.clock);
      expect(e.code).toBe('runtime.invalid_argument');
      expect(e.detail?.['field']).toBe('calibration');
      // chặn theo loại tay (kèm `type`), trước mọi kiểm nội dung
      expect(e.detail?.['type']).toBeDefined();
    }
    expect(await s.rt.getDeviceCalibration('leader')).toBeNull();
  });

  it('TM.9.api.busy: useDeviceCalibration khi đang teleop → runtime.busy; không đang calibrate → finishDeviceCalibration invalid_state', async () => {
    const s = setup();
    await ready(s);
    expect((await err(s.rt.finishDeviceCalibration('follower'), s.clock)).code).toBe(
      'runtime.invalid_state',
    );
    await s.clock.drive(s.rt.startTeleop({ map: LEFT_MAP, fps: 30 }));
    const e = await err(
      s.rt.useDeviceCalibration({ role: 'follower', calibration: fakeM1Calibration() }),
      s.clock,
    );
    expect(e.code).toBe('runtime.busy');
    await s.clock.drive(s.rt.stop());
  });

  it('TM.9.cal.flow: prepare → zero → gripper_range → finishDeviceCalibration: trả bản, dùng luôn, về idle, configure', async () => {
    const s = setup();
    await s.clock.drive(s.rt.connect(s.req('follower')));
    expect(await s.rt.listCalibrationSteps('follower')).toHaveLength(3);
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'prepare' }));
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'zero' }));
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'gripper_range' }));
    await s.clock.runFor(200);
    await s.clock.drive(s.rt.stopCalibrationRange('follower'));
    const doc = await s.clock.drive(s.rt.finishDeviceCalibration('follower'));
    expect(doc.format).toBe(FAKE_M1_FORMAT);
    expect(await s.rt.getState()).toBe('idle');
    expect(await s.rt.getDeviceCalibration('follower')).toEqual(doc);
    expect(s.rt.armInfo('follower')!.calibrated).toBe(true);
    // configure như sau finishCalibration: follower bật torque (17 servo, không lift, không bánh xe)
    expect(s.m1.torqueOn()).toHaveLength(16);
  });

  it('TM.9.cal.invalid_cancel: số đo sai → hal.calibration_invalid, phiên còn; huỷ → dùng lại bản trước', async () => {
    const s = setup();
    await s.clock.drive(s.rt.connect(s.req('follower')));
    const prev = fakeM1Calibration();
    await s.clock.drive(s.rt.useDeviceCalibration({ role: 'follower', calibration: prev }));
    s.proc.badZero = true;
    for (const id of ['prepare', 'zero']) {
      await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: id }));
    }
    // đang calibrate: coi như chưa có
    expect(s.rt.armInfo('follower')!.calibrated).toBe(false);
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'gripper_range' }));
    await s.clock.drive(s.rt.stopCalibrationRange('follower'));
    const e = await err(s.rt.finishDeviceCalibration('follower'), s.clock);
    expect(e.code).toBe('hal.calibration_invalid');
    expect(e.detail?.['motor']).toBe('left_shoulder');
    expect(await s.rt.getState()).toBe('calibrate');
    s.m1.doc = null;
    await s.clock.drive(s.rt.cancelCalibration('follower'));
    expect(await s.rt.getState()).toBe('idle');
    expect(await s.rt.getDeviceCalibration('follower')).toEqual(prev);
    expect(s.m1.doc).toEqual(prev);
  });

  for (const which of ['wrongFormat', 'wrongType'] as const) {
    it(`TM.9.cal.wrong_doc: finishDevice trả sai ${which === 'wrongFormat' ? 'format' : 'robotType'} → không dùng, huỷ phiên`, async () => {
      const s = setup();
      await s.clock.drive(s.rt.connect(s.req('follower')));
      s.proc[which] = true;
      for (const id of ['prepare', 'zero', 'gripper_range']) {
        await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: id }));
      }
      await s.clock.drive(s.rt.stopCalibrationRange('follower'));
      const e = await err(s.rt.finishDeviceCalibration('follower'), s.clock);
      expect(e.code).toBe('hal.calibration_invalid');
      expect(await s.rt.getDeviceCalibration('follower')).toBeNull();
      expect(await s.rt.getState()).toBe('idle');
    });
  }
});

describe('TM.9 lớp an toàn: khoá bị chặn', () => {
  it('TM.9.filter.blocked: khoá bị chặn luôn bị bỏ, kể cả khi không có biên hay tắt kẹp', () => {
    const f = new SafetyFilter(
      { maxRelativeTarget: null, watchdogMs: 200, clampToRange: false },
      null,
      { blocked: ['lift.pos'] },
    );
    const r = f.filter({ 'lift.pos': 10, 'left_pan.pos': 1 }, null);
    expect(r.action).toEqual({ 'left_pan.pos': 1 });
    expect(r.dropped).toEqual(['lift.pos']);
  });

  it('TM.9.filter.enforce: enforce kẹp và bỏ khoá thiếu biên dù clampToRange=false', () => {
    const f = new SafetyFilter(
      { maxRelativeTarget: null, watchdogMs: 200, clampToRange: false },
      { 'a.pos': { min: -1, max: 1 } },
      { enforce: true },
    );
    const r = f.filter({ 'a.pos': 5, 'b.pos': 0 }, null);
    expect(r.action).toEqual({ 'a.pos': 1 });
    expect(r.dropped).toEqual(['b.pos']);
  });
});

describe('TM.9 kiểm plugin lúc kết nối (LOG-GD0 (b))', () => {
  const cases: [string, Partial<Record<string, unknown>> | null, (m: FakeM1Arm) => void, string][] =
    [
      ['trường plugin lạ', { wheelBase: 0.3 }, () => undefined, 'plugin.wheelBase'],
      [
        'trường capabilities lạ',
        {
          capabilities: {
            torqueControl: true,
            autoCalibrate: false,
            backdrivable: false,
            buses: ['main'],
            hotIoTimeoutMs: 12,
            calibrationFormat: FAKE_M1_FORMAT,
            maxSpeed: 1,
          },
        },
        () => undefined,
        'capabilities.maxSpeed',
      ],
      [
        'trường khớp lạ',
        {
          joints: FAKE_M1_JOINTS.map((name, i) => ({
            name,
            motorId: i + 1,
            model: 'sts3215',
            norm: 'degrees',
            ...(i === 0 ? { velocityLimit: 1 } : {}),
          })),
        },
        () => undefined,
        'joints.left_pan',
      ],
      [
        'servos[0] không phải servo chính',
        {
          joints: FAKE_M1_JOINT_SPECS.map((j) =>
            j.name === 'left_elbow' && j.servos ? { ...j, servos: [...j.servos].reverse() } : j,
          ),
        },
        () => undefined,
        'joints.left_elbow',
      ],
      [
        'servo phụ trùng ID với khớp',
        { auxServos: [{ name: 'wheel_0', motorId: 2, model: 'sts3215' }] },
        () => undefined,
        'auxServos.0',
      ],
      [
        'calibrationFormat mà thiết bị không có commandBounds',
        null,
        (m) => Object.assign(m, { commandBounds: undefined }),
        'calibrationFormat',
      ],
      [
        'calibrationFormat mà thiết bị không có useDeviceCalibration',
        null,
        (m) => Object.assign(m, { useDeviceCalibration: undefined }),
        'calibrationFormat',
      ],
    ];
  for (const [name, patch, mut, field] of cases) {
    it(`TM.9.plugin.reject: ${name} → runtime.invalid_argument field=${field}, ngắt, không bật torque`, async () => {
      const s = setup({ ...(patch ? { patch } : {}), m1: mut });
      const e = await err(s.rt.connect(s.req('follower')), s.clock);
      expect(e.code).toBe('runtime.invalid_argument');
      expect(String(e.detail?.['field'])).toContain(field);
      expect(s.rt.armInfo('follower')).toBeNull();
      expect(s.m1.writes.filter((w) => w.reg === 'Torque_Enable' && w.value === 1)).toHaveLength(0);
      await s.clock.runFor(10);
      expect(s.m1.calls).toContain('disconnect');
    });
  }

  it('TM.9.plugin.reject_finishDevice: calibrationFormat mà quy trình không có finishDevice → từ chối', async () => {
    const s = setup();
    const proc = s.proc as unknown as Record<string, unknown>;
    proc['finishDevice'] = undefined;
    const e = await err(s.rt.connect(s.req('follower')), s.clock);
    expect(e.code).toBe('runtime.invalid_argument');
    expect(e.detail?.['field']).toBe('calibrationFormat');
  });
});

describe('TM.9 teleop, biên lệnh, khớp khoá', () => {
  it('TM.9.teleop.partial: bảng tay trái → chỉ 6 khớp trái nhận lệnh; tay phải, lift, bánh xe không có gói ghi nào', async () => {
    const s = setup();
    await ready(s);
    const right0 = Object.fromEntries(
      Object.entries(await s.clock.drive(s.m1.readState())).filter(([k]) => k.startsWith('right_')),
    );
    await s.clock.drive(s.rt.startTeleop({ map: LEFT_MAP, fps: 30 }));
    await s.clock.runFor(2000);
    await s.clock.drive(s.rt.stop());
    const left = new Set(LEFT.map((j) => `left_${j}.pos`));
    expect(s.m1.sent.length).toBeGreaterThan(50);
    for (const x of s.m1.sent)
      for (const k of Object.keys(x.action)) expect(left.has(k)).toBe(true);
    for (const n of FAKE_M1_SERVOS.filter((n) => !n.startsWith('left_'))) {
      expect(goalWrites(s.m1, n)).toBe(0);
    }
    // khớp ngoài bảng giữ vị trí lúc vào phiên
    const now = await s.clock.drive(s.m1.readState());
    for (const [k, v] of Object.entries(right0)) expect(now[k]).toBeCloseTo(v, 6);
    expect(torqueOnWrites(s.m1, 'lift')).toBe(0);
    for (const w of ['wheel_0', 'wheel_1', 'wheel_2']) expect(torqueOnWrites(s.m1, w)).toBe(0);
  });

  it('TM.9.teleop.locked_map: bảng ghép lái lift (khớp khoá) → runtime.invalid_joint_map, không configure', async () => {
    const s = setup();
    await ready(s);
    const map: JointMap = {
      ...LEFT_MAP,
      rules: [
        ...LEFT_MAP.rules,
        { leader: 'gripper', follower: 'lift', scale: 1, offset: 0 },
      ].filter((r) => r.follower !== 'left_gripper'),
    };
    const e = await err(s.rt.startTeleop({ map, fps: 30 }), s.clock);
    expect(e.code).toBe('runtime.invalid_joint_map');
    expect(s.m1.torqueOn()).toHaveLength(0);
  });

  it('TM.9.rollout.locked: nguồn lệnh có lift.pos → lift không bao giờ được gửi, khớp khác vẫn chạy', async () => {
    const s = setup();
    await ready(s);
    // thiết bị lỡ trả biên cho lift: runtime vẫn không gửi (khớp `locked`)
    s.m1.boundsOverride = { ...s.m1.commandBounds(), 'lift.pos': { min: 0, max: 100 } };
    const source = () =>
      Object.fromEntries(FAKE_M1_JOINTS.map((j) => [`${j}.pos`, j === 'lift' ? 90 : 3]));
    await s.clock.drive(s.rt.startSourceRollout({ fps: 30, source }));
    await s.clock.runFor(1000);
    await s.clock.drive(s.rt.stop());
    expect(s.m1.sent.length).toBeGreaterThan(20);
    for (const x of s.m1.sent) expect('lift.pos' in x.action).toBe(false);
    expect(s.m1.sent.at(-1)!.action['left_pan.pos']).toBeCloseTo(3, 6);
    expect(goalWrites(s.m1, 'lift')).toBe(0);
  });

  it('TM.9.bounds.device: commandBounds hẹp hơn limits thắng, và vẫn kẹp khi clampToRange=false', async () => {
    const s = setup({ trajectory: wild });
    await ready(s);
    s.m1.boundsOverride = {
      ...s.m1.commandBounds(),
      'left_pan.pos': { min: -10, max: 12 },
    };
    await s.clock.drive(
      s.rt.setSafety({ maxRelativeTarget: 5, watchdogMs: 200, clampToRange: false }),
    );
    await s.clock.drive(s.rt.startTeleop({ map: LEFT_MAP, fps: 30 }));
    await s.clock.runFor(3000);
    await s.clock.drive(s.rt.stop());
    const pan = s.m1.sent.map((x) => x.action['left_pan.pos']!).filter((v) => v !== undefined);
    expect(Math.min(...pan)).toBeGreaterThanOrEqual(-10);
    expect(Math.max(...pan)).toBeLessThanOrEqual(12);
    expect(Math.max(...pan)).toBeCloseTo(12, 6);
  });

  it('TM.9.bounds.intersect: commandBounds rộng hơn JointSpec.limits → kẹp theo limits', async () => {
    const s = setup({ trajectory: wild });
    await ready(s);
    s.m1.boundsOverride = {
      ...s.m1.commandBounds(),
      'left_wrist_flex.pos': { min: -500, max: 500 },
    };
    await s.clock.drive(s.rt.startTeleop({ map: LEFT_MAP, fps: 30 }));
    await s.clock.runFor(3000);
    await s.clock.drive(s.rt.stop());
    const lim = FAKE_M1_LIMITS['left_wrist_flex']!;
    const v = s.m1.sent.map((x) => x.action['left_wrist_flex.pos']!);
    expect(Math.min(...v)).toBeCloseTo(lim.min, 6);
    expect(Math.max(...v)).toBeCloseTo(lim.max, 6);
  });

  const reject: [
    string,
    (
      | Record<string, { min: number; max: number }>
      | ((b: Record<string, { min: number; max: number }>) => void)
    ),
  ][] = [
    ['thiếu khoá', (b) => delete b['left_elbow.pos']],
    ['min không hữu hạn', (b) => (b['left_elbow.pos'] = { min: Number.NaN, max: 10 })],
    ['max vô hạn', (b) => (b['left_elbow.pos'] = { min: -10, max: Number.POSITIVE_INFINITY })],
    ['min > max', (b) => (b['left_elbow.pos'] = { min: 10, max: -10 })],
    ['giao rỗng với limits', (b) => (b['left_elbow.pos'] = { min: 95, max: 120 })],
  ];
  // Khớp không khai `limits` thì không còn lớp giao khoảng che: bảng của thiết bị phải tự đúng.
  const noLimits = {
    joints: FAKE_M1_JOINT_SPECS.map((j) => {
      if (j.name !== 'left_elbow') return j;
      const { limits: _drop, ...rest } = j;
      return rest;
    }),
  };
  for (const [name, mut, limits] of [
    ...reject.map(([n, m]) => [n, m, true] as const),
    ...reject.slice(0, 4).map(([n, m]) => [n, m, false] as const),
  ]) {
    it(`TM.9.bounds.reject: ${name}${limits ? '' : ' (khớp không có limits)'} → bỏ riêng left_elbow (giữ vị trí, lastRejected), khớp khác vẫn chạy`, async () => {
      const s = setup(limits ? {} : { patch: noLimits });
      await ready(s);
      const b = { ...s.m1.commandBounds() } as Record<string, { min: number; max: number }>;
      if (typeof mut === 'function') mut(b);
      s.m1.boundsOverride = b;
      await s.clock.drive(s.rt.startTeleop({ map: LEFT_MAP, fps: 30 }));
      await s.clock.runFor(1000);
      expect(s.rt.lastRejected()).toEqual(['left_elbow.pos']);
      await s.clock.drive(s.rt.stop());
      expect(goalWrites(s.m1, 'left_elbow')).toBe(0);
      expect(goalWrites(s.m1, 'left_elbow_b')).toBe(0);
      expect(goalWrites(s.m1, 'left_pan')).toBeGreaterThan(20);
    });
  }

  it('TM.9.bounds.empty: bảng biên rỗng → hal.not_calibrated, không mở phiên, không bật torque', async () => {
    const s = setup();
    await ready(s);
    s.m1.boundsOverride = {};
    const e = await err(s.rt.startTeleop({ map: LEFT_MAP, fps: 30 }), s.clock);
    expect(e.code).toBe('hal.not_calibrated');
    expect(await s.rt.getState()).toBe('idle');
    expect(s.m1.torqueOn()).toHaveLength(0);
    expect(s.m1.sent).toHaveLength(0);
  });

  it('TM.9.teleop.not_calibrated: M1 chưa có calibration định dạng riêng → hal.not_calibrated', async () => {
    const s = setup();
    await s.clock.drive(s.rt.connect(s.req('leader')));
    await s.clock.drive(
      s.rt.useCalibration({ role: 'leader', calibration: structuredClone(s.leader.regs) }),
    );
    await s.clock.drive(s.rt.connect(s.req('follower')));
    const e = await err(s.rt.startTeleop({ map: LEFT_MAP, fps: 30 }), s.clock);
    expect(e.code).toBe('hal.not_calibrated');
    expect(s.m1.torqueOn()).toHaveLength(0);
  });
});

describe('TM.9 tay kiểu LeRobot khai limits và locked (không có commandBounds)', () => {
  it('TM.9.lerobot.limits_locked: biên LeRobot giao limits, luôn kẹp; khớp locked không nhận lệnh', async () => {
    const clock = new VirtualClock();
    const h = harness(clock, { leader: { trajectory: wild } });
    const base = h.deps.plugins['fake_follower']!;
    const joints = JOINTS.map((j) =>
      j.name === 'shoulder_pan'
        ? { ...j, limits: { min: -5, max: 7 } }
        : j.name === 'wrist_roll'
          ? { ...j, locked: true }
          : j,
    );
    const deps = { ...h.deps, plugins: { ...h.deps.plugins, fake_follower: { ...base, joints } } };
    const rt = new Runtime(deps);
    await connectArm(clock, rt, h, 'leader');
    await connectArm(clock, rt, h, 'follower');
    const e = await err(rt.startTeleop({ map: MAP, fps: 30 }), clock);
    expect(e.code).toBe('runtime.invalid_joint_map');
    await clock.drive(rt.setSafety({ maxRelativeTarget: 5, watchdogMs: 200, clampToRange: false }));
    const map = { ...MAP, rules: MAP.rules.filter((r) => r.follower !== 'wrist_roll') };
    await clock.drive(rt.startTeleop({ map, fps: 30 }));
    await clock.runFor(3000);
    await clock.drive(rt.stop());
    const pan = h.follower.sent.map((x) => x.action['shoulder_pan.pos']!);
    expect(Math.min(...pan)).toBeCloseTo(-5, 6);
    expect(Math.max(...pan)).toBeCloseTo(7, 6);
    // khớp không khai limits, tắt kẹp: vẫn được gửi (không bị bỏ vì thiếu biên)
    const elbow = h.follower.sent.filter((x) => 'elbow_flex.pos' in x.action);
    expect(elbow.length).toBeGreaterThan(50);
    for (const x of h.follower.sent) expect('wrist_roll.pos' in x.action).toBe(false);
    // nguồn lệnh không qua bảng ghép (rollout) có wrist_roll: vẫn không gửi
    const n0 = h.follower.sent.length;
    const source = () => Object.fromEntries(MOTORS.map((m) => [`${m}.pos`, 1]));
    await clock.drive(rt.startSourceRollout({ fps: 30, source }));
    await clock.runFor(1000);
    await clock.drive(rt.stop());
    const after = h.follower.sent.slice(n0);
    expect(after.length).toBeGreaterThan(20);
    for (const x of after) expect('wrist_roll.pos' in x.action).toBe(false);
  });
});

describe('TM.9 lỗi thiết bị tự chốt', () => {
  async function teleop(s: Setup) {
    await ready(s);
    await s.clock.drive(s.rt.startTeleop({ map: SYM_MAP, fps: 30 }));
    await s.clock.runFor(500);
  }

  it('TM.9.fault.pair: hal.pair_mismatch giữa teleop → fault trong 1 tick, không gửi lệnh giữ, cặp không được bật lại', async () => {
    const s = setup();
    await teleop(s);
    s.m1.pairFaultNext = 'left_shoulder';
    await s.clock.runFor(200);
    const at = s.m1.pairFaultAt!;
    expect(at).not.toBeNull();
    const f = s.events['runtime.state'].find((e) => e.payload.state === 'fault')!;
    expect(f.payload.error?.code).toBe('hal.pair_mismatch');
    expect(f.t - at).toBeLessThan(1000 / 30);
    expect(s.m1.sent.filter((x) => x.t >= at)).toHaveLength(0);
    // không cả thử gửi lệnh giữ vị trí tới thiết bị đã chốt lỗi
    expect(s.m1.sendCalls.filter((t) => t >= at)).toHaveLength(0);
    await s.clock.runFor(5000);
    for (const n of ['left_shoulder', 'left_shoulder_b']) {
      expect(
        s.m1.writes.filter(
          (w) => w.servo === n && w.reg === 'Torque_Enable' && w.t >= at && w.value === 1,
        ),
      ).toHaveLength(0);
    }
  });

  for (const code of ['hal.out_of_soft_limits', 'hal.torque_enable_failed', 'hal.pair_mismatch']) {
    it(`TM.9.fault.send: sendAction ném ${code} → fault ở chính tick đó, không gửi lệnh giữ`, async () => {
      const s = setup();
      await teleop(s);
      const n0 = s.m1.sent.length;
      const t0 = s.clock.now();
      s.m1.sendFaultNext = code;
      await s.clock.runFor(300);
      const f = s.events['runtime.state'].find((e) => e.payload.state === 'fault')!;
      expect(f.payload.error?.code).toBe(code);
      expect(f.t - t0).toBeLessThan(1000 / 30 + 5);
      expect(s.m1.sent.length).toBe(n0);
    });
  }

  it('TM.9.fault.reset: reset sau lệch cặp → đường khẩn xác nhận, resume, rồi clearFault; về idle, chạy lại được', async () => {
    const s = setup();
    await teleop(s);
    s.m1.pairFaultNext = 'right_elbow';
    await s.clock.runFor(200);
    expect(await s.rt.getState()).toBe('fault');
    // chưa reset: không bật được torque, không mở phiên
    expect((await err(s.rt.startTeleop({ map: SYM_MAP, fps: 30 }), s.clock)).code).toBe(
      'runtime.invalid_state',
    );
    s.m1.calls.length = 0;
    await s.clock.drive(s.rt.reset());
    expect(await s.rt.getState()).toBe('idle');
    expect(s.m1.calls).toEqual(['emergencyTorqueOff', 'resume', 'clearFault']);
    expect(s.m1.fault).toBeNull();
    expect(s.m1.torqueOn()).toHaveLength(0);
    await s.clock.drive(s.rt.startTeleop({ map: SYM_MAP, fps: 30 }));
    await s.clock.runFor(300);
    expect(await s.rt.getState()).toBe('teleop');
    await s.clock.drive(s.rt.stop());
  });

  it('TM.9.fault.reset_estop: reset sau dừng khẩn cũng gọi clearFault sau resume', async () => {
    const s = setup();
    await teleop(s);
    await s.clock.drive(s.rt.estop());
    s.m1.calls.length = 0;
    await s.clock.drive(s.rt.reset());
    expect(s.m1.calls).toEqual(['emergencyTorqueOff', 'resume', 'clearFault']);
  });

  it('TM.9.fault.reset_unconfirmed: reset sau lệch cặp mà đường khẩn không xác nhận → giữ fault, không clearFault', async () => {
    const s = setup();
    await teleop(s);
    s.m1.pairFaultNext = 'left_elbow';
    await s.clock.runFor(200);
    s.m1.estopMode = 'unconfirmed';
    s.m1.calls.length = 0;
    const e = await err(s.rt.reset(), s.clock);
    expect(e.code).toBe('runtime.estop_incomplete');
    expect(await s.rt.getState()).toBe('fault');
    expect(s.m1.calls).not.toContain('clearFault');
    expect(s.m1.calls).not.toContain('resume');
    expect(s.m1.fault).not.toBeNull();
  });

  it('TM.9.fault.configure: configure ném hal.torque_enable_failed lúc vào teleop → fault, reset về idle', async () => {
    const s = setup();
    await ready(s);
    s.m1.configureFault = 'hal.torque_enable_failed';
    const e = await err(s.rt.startTeleop({ map: LEFT_MAP, fps: 30 }), s.clock);
    expect(e.code).toBe('hal.torque_enable_failed');
    expect(await s.rt.getState()).toBe('fault');
    s.m1.configureFault = null;
    await s.clock.drive(s.rt.reset());
    expect(await s.rt.getState()).toBe('idle');
    expect(s.m1.calls.slice(-2)).toEqual(['resume', 'clearFault']);
  });

  it('TM.9.fault.set_torque: setTorque(true) ném hal.out_of_soft_limits → fault, không servo nào bật', async () => {
    const s = setup();
    await ready(s);
    s.m1.outOfLimits = true;
    const e = await err(s.rt.setTorque({ role: 'follower', on: true }), s.clock);
    expect(e.code).toBe('hal.out_of_soft_limits');
    expect(await s.rt.getState()).toBe('fault');
    expect(s.m1.torqueOn()).toHaveLength(0);
  });
});

describe('TM.9 dừng khẩn, ngắt, nhiệt với 20 servo', () => {
  const ALL20 = FAKE_M1_SERVOS.map((n) => `follower.${n}`).sort();
  const motorsOf = (e: ContractError) =>
    String(e.detail?.['motors'])
      .split(',')
      .filter((m) => m.startsWith('follower.'))
      .sort();

  it('TM.9.estop.report20: đường khẩn không xác nhận → báo cáo liệt kê đủ 20 servo (servo B, bánh xe)', async () => {
    const s = setup();
    await ready(s);
    await s.clock.drive(s.rt.startTeleop({ map: LEFT_MAP, fps: 30 }));
    await s.clock.runFor(200);
    s.m1.estopMode = 'unconfirmed';
    await s.clock.drive(s.rt.estop());
    const e = s.events['runtime.error'].find((x) => x.payload.code === 'runtime.estop_incomplete')!;
    expect(motorsOf(e.payload)).toEqual(ALL20);
  });

  it('TM.9.estop.report20_hang: đường khẩn treo (runtime ghi "*") → mở rộng thành đủ 20 servo', async () => {
    const s = setup();
    await ready(s);
    s.m1.estopMode = 'hang';
    await s.clock.drive(s.rt.estop());
    const e = s.events['runtime.error'].find((x) => x.payload.code === 'runtime.estop_incomplete')!;
    expect(motorsOf(e.payload)).toEqual(ALL20);
  });

  it('TM.9.estop.report20_configure: nhả torque sau configure lỗi không được → báo cáo dự phòng đủ 20 servo', async () => {
    const s = setup();
    await ready(s);
    s.m1.configureFault = 'bus.timeout';
    s.m1.ignoreTorqueOff = true;
    // configure lỗi nhưng torque vẫn bật (servo nuốt lệnh tắt)
    s.m1.torque['left_pan'] = true;
    const e = await err(s.rt.startTeleop({ map: LEFT_MAP, fps: 30 }), s.clock);
    expect(e.code).toBe('runtime.estop_incomplete');
    expect(motorsOf(e)).toEqual(ALL20);
  });

  it('TM.9.estop.all_off: dừng khẩn và ngắt kết nối tắt cả 20 servo, gồm bánh xe; không gói bật torque nào tới lift, bánh xe', async () => {
    const s = setup();
    await ready(s);
    await s.clock.drive(s.rt.startTeleop({ map: SYM_MAP, fps: 30 }));
    await s.clock.runFor(300);
    // giả bánh xe đang bật torque lúc kết nối (lỗi giả của mục E)
    for (const w of ['wheel_0', 'wheel_1', 'wheel_2']) s.m1.torque[w] = true;
    await s.clock.drive(s.rt.estop());
    expect(await s.rt.getState()).toBe('estopped');
    expect(s.m1.torqueOn()).toHaveLength(0);
    await s.clock.drive(s.rt.reset());
    for (const w of ['wheel_0', 'wheel_1', 'wheel_2']) s.m1.torque[w] = true;
    await s.clock.drive(s.rt.disconnect('follower'));
    expect(s.m1.torqueOn()).toHaveLength(0);
    for (const n of ['lift', 'wheel_0', 'wheel_1', 'wheel_2']) {
      expect(torqueOnWrites(s.m1, n)).toBe(0);
      expect(goalWrites(s.m1, n)).toBe(0);
    }
  });

  it('TM.9.servo.entry20: nhiệt lúc vào phiên theo 20 tên: cảnh báo ở servo B và bánh xe; bánh xe quá 70 °C → từ chối, không bật torque', async () => {
    const s = setup();
    await ready(s);
    s.m1.temperatures['left_shoulder_b'] = 65;
    s.m1.temperatures['wheel_1'] = 62;
    await s.clock.drive(s.rt.startTeleop({ map: LEFT_MAP, fps: 30 }));
    const warned = s.events['runtime.servo'].map((e) => e.payload.motor);
    expect(warned).toEqual(expect.arrayContaining(['left_shoulder_b', 'wheel_1']));
    await s.clock.drive(s.rt.stop());
    await s.clock.drive(s.rt.setTorque({ role: 'follower', on: false }));
    s.m1.temperatures['wheel_2'] = 75;
    const e = await err(s.rt.startTeleop({ map: LEFT_MAP, fps: 30 }), s.clock);
    expect(e.code).toBe('bus.overheat');
    expect(e.detail?.['motor']).toBe('wheel_2');
    expect(s.m1.torqueOn()).toHaveLength(0);
  });

  it('TM.9.servo.loop20: bit OVERHEAT ở servo B giữa teleop → cảnh báo runtime.servo theo tên servo B, rồi fault bus.overheat', async () => {
    const s = setup();
    await ready(s);
    await s.clock.drive(s.rt.startTeleop({ map: LEFT_MAP, fps: 30 }));
    s.m1.statusBits['right_elbow_b'] = FEETECH_ERROR_BIT.OVERHEAT;
    await s.clock.runFor(300);
    const w = s.events['runtime.servo'].find((e) => e.payload.motor === 'right_elbow_b');
    expect(w?.payload.code).toBe('bus.overheat');
    // Follower: bit giữ 200 ms thì vào fault (chốt 24/11/2026, EC.P.15), báo đúng servo B.
    const f = s.events['runtime.error'].find((e) => e.payload.code === 'bus.overheat');
    expect(f?.payload.detail?.['motor']).toBe('right_elbow_b');
    expect(await s.rt.getState()).toBe('fault');
  });
});

describe('TM.10 (phần plugin giả): 60 s ở 30 Hz, 13 khớp + 3 servo phụ', () => {
  it('TM.10.fake60s: teleop đối xứng 60 s không lỡ hạn, lift và bánh xe không nhận gói ghi nào', async () => {
    const s = setup();
    await ready(s);
    const w0 = s.m1.writes.length;
    await s.clock.drive(s.rt.startTeleop({ map: SYM_MAP, fps: 30 }));
    await s.clock.runFor(60_000);
    await s.clock.drive(s.rt.stop());
    const ticks = s.events['runtime.tick'].map((e) => e.payload);
    expect(ticks.length).toBeGreaterThanOrEqual(59);
    for (const t of ticks) expect(t.missedDeadlines).toBe(0);
    for (const t of ticks.slice(1)) expect(t.hz).toBeGreaterThan(29);
    expect(s.m1.sent.length).toBeGreaterThanOrEqual(1790);
    expect(s.events['runtime.error']).toHaveLength(0);
    const session = s.m1.writes.slice(w0);
    for (const n of ['lift', 'wheel_0', 'wheel_1', 'wheel_2']) {
      expect(session.filter((w) => w.servo === n)).toHaveLength(0);
    }
    // 12 khớp được lái, cặp ghép đôi ra hai servo
    const driven = new Set(session.filter((w) => w.reg === 'Goal_Position').map((w) => w.servo));
    expect(driven.size).toBe(16);
  }, 60_000);
});

describe('QC2 vòng 1 (m1-runtime)', () => {
  for (const kind of ['teleop', 'rollout'] as const) {
    it(`TM.9.entry.pair: lệch cặp ở lần đọc điểm tựa sau configure (${kind}) → fault, tắt đủ servo, reset chạy đủ chuỗi`, async () => {
      const s = setup();
      await ready(s);
      s.m1.pairFaultNext = 'left_shoulder';
      const start =
        kind === 'teleop'
          ? s.rt.startTeleop({ map: SYM_MAP, fps: 30 })
          : s.rt.startSourceRollout({ fps: 30, source: () => ({ 'left_pan.pos': 1 }) });
      const e = await err(start, s.clock);
      expect(e.code).toBe('hal.pair_mismatch');
      expect(await s.rt.getState()).toBe('fault');
      expect(s.m1.torqueOn()).toHaveLength(0);
      expect(s.rt.armInfo('follower')!.torque).toBe(false);
      s.m1.calls.length = 0;
      await s.clock.drive(s.rt.reset());
      expect(s.m1.calls).toEqual(['emergencyTorqueOff', 'resume', 'clearFault']);
      expect(await s.rt.getState()).toBe('idle');
      expect(s.m1.fault).toBeNull();
    });
  }

  it('TM.9.entry.other: lỗi khác ở lần đọc điểm tựa → nhả torque các tay đã configure, phiên không mở', async () => {
    const s = setup();
    await ready(s);
    const orig = s.m1.readState.bind(s.m1);
    let first = true;
    s.m1.readState = () => {
      if (first) {
        first = false;
        return Promise.reject(Object.assign(new Error('mất gói'), { code: 'bus.timeout' }));
      }
      return orig();
    };
    const e = await err(s.rt.startTeleop({ map: LEFT_MAP, fps: 30 }), s.clock);
    expect(e.code).toBe('bus.timeout');
    expect(await s.rt.getState()).toBe('idle');
    expect(s.m1.torqueOn()).toHaveLength(0);
    expect(s.rt.armInfo('follower')!.torque).toBe(false);
  });

  it('TM.9.entry.release_fail: lỗi ở lần đọc điểm tựa mà nhả torque không được → estop_incomplete liệt kê đủ 20 servo', async () => {
    const s = setup();
    await ready(s);
    const orig = s.m1.readState.bind(s.m1);
    let first = true;
    s.m1.readState = () => {
      if (first) {
        first = false;
        return Promise.reject(Object.assign(new Error('mất gói'), { code: 'bus.timeout' }));
      }
      return orig();
    };
    s.m1.ignoreTorqueOff = true;
    const e = await err(s.rt.startTeleop({ map: LEFT_MAP, fps: 30 }), s.clock);
    expect(e.code).toBe('bus.timeout');
    expect(await s.rt.getState()).toBe('fault');
    const inc = s.events['runtime.error'].find(
      (x) => x.payload.code === 'runtime.estop_incomplete',
    )!;
    expect(inc.payload.detail?.['phase']).toBe('start');
    const motors = String(inc.payload.detail?.['motors']).split(',').sort();
    expect(motors).toEqual(FAKE_M1_SERVOS.map((n) => `follower.${n}`).sort());
  });

  it('TM.9.fault.misaligned: sau reset cặp vẫn lệch → configure đọc lại cặp, ném hal.pair_mismatch, không bật servo nào', async () => {
    const s = setup();
    await ready(s);
    await s.clock.drive(s.rt.startTeleop({ map: SYM_MAP, fps: 30 }));
    await s.clock.runFor(300);
    s.m1.pairFaultNext = 'left_elbow';
    s.m1.pairMisaligned = 'left_elbow';
    await s.clock.runFor(200);
    await s.clock.drive(s.rt.reset());
    expect(s.m1.fault).toBeNull();
    const e = await err(s.rt.startTeleop({ map: SYM_MAP, fps: 30 }), s.clock);
    expect(e.code).toBe('hal.pair_mismatch');
    expect(await s.rt.getState()).toBe('fault');
    expect(s.m1.torqueOn()).toHaveLength(0);
  });

  it('TM.9.fault.leader: leader ném lỗi thiết bị → follower fault trong 1 tick, có lệnh giữ vị trí', async () => {
    const s = setup();
    await ready(s);
    await s.clock.drive(s.rt.startTeleop({ map: LEFT_MAP, fps: 30 }));
    await s.clock.runFor(300);
    const t0 = s.clock.now();
    s.leader.readState = () =>
      Promise.reject(Object.assign(new Error('lệch'), { code: 'hal.pair_mismatch' }));
    await s.clock.runFor(300);
    const f = s.events['runtime.state'].find((x) => x.payload.state === 'fault')!;
    expect(f.payload.error?.code).toBe('hal.pair_mismatch');
    expect(f.t - t0).toBeLessThan(1000 / 30 + 5);
  });

  it('TM.9.reset.estop_race: dừng khẩn chen giữa lúc reset đang kiểm → reset bỏ, không về idle, không clearFault', async () => {
    const s = setup();
    await ready(s);
    await s.clock.drive(s.rt.startTeleop({ map: SYM_MAP, fps: 30 }));
    await s.clock.runFor(200);
    s.m1.pairFaultNext = 'left_shoulder';
    await s.clock.runFor(200);
    expect(await s.rt.getState()).toBe('fault');
    s.m1.calls.length = 0;
    const resetting = s.rt.reset();
    resetting.catch(() => undefined);
    await s.clock.runFor(1); // reset đang chờ đường khẩn (2 ms)
    const stopping = s.rt.estop();
    const e = await err(resetting, s.clock);
    await s.clock.drive(stopping);
    expect(e.code).toBe('runtime.invalid_state');
    expect(await s.rt.getState()).toBe('estopped');
    expect(s.m1.calls).not.toContain('clearFault');
    expect(s.m1.calls).not.toContain('resume');
  });

  it('TM.9.estop.report20_empty: báo cáo chưa xác nhận mà rỗng → mở rộng thành đủ 20 servo', async () => {
    const s = setup();
    await ready(s);
    s.m1.estopMode = 'empty';
    await s.clock.drive(s.rt.estop());
    const e = s.events['runtime.error'].find((x) => x.payload.code === 'runtime.estop_incomplete')!;
    const motors = String(e.payload.detail?.['motors']).split(',').sort();
    expect(motors).toEqual(FAKE_M1_SERVOS.map((n) => `follower.${n}`).sort());
  });
});

/**
 * Dừng khẩn chen vào lúc `abortEntry` chạy (đóng có điều kiện của m1-runtime a, QC2 đột biến A5). Vào phiên lỗi ở lần
 * đọc điểm tựa sau `configure`: runtime nhả torque (lỗi thường) hoặc gọi đường khẩn (lỗi thiết bị tự chốt). Dừng
 * khẩn chen vào ở bất kỳ điểm nào thì báo cáo của đường khẩn quyết định: vào `estopped`, không `fault`, không
 * `runtime.estop_incomplete`, không servo nào còn bật; `reset` đi đủ chuỗi và gọi `clearFault`.
 */
describe('abortEntry và dừng khẩn chen vào', () => {
  const timeout = () => Object.assign(new Error('mất gói'), { code: 'bus.timeout' });

  /** Lần đọc điểm tựa (readState đầu tiên sau configure) ném `code`; `during` chạy ngay trước khi ném. */
  function failAnchor(
    s: Setup,
    o: { readonly code: 'bus.timeout' | 'hal.pair_mismatch'; readonly during?: () => unknown },
  ): void {
    const orig = s.m1.readState.bind(s.m1);
    let first = true;
    s.m1.readState = async () => {
      if (!first) return orig();
      first = false;
      if (o.code === 'hal.pair_mismatch') s.m1.pairFaultNext = 'left_shoulder';
      let e: unknown = timeout();
      try {
        if (o.code === 'hal.pair_mismatch') await orig();
        else await s.clock.sleepUntil(s.clock.now() + 3);
      } catch (x) {
        e = x;
      }
      await o.during?.();
      throw e;
    };
  }

  function noFaultAfter(s: Setup, t: number): void {
    const states = s.events['runtime.state'].filter((e) => e.t >= t).map((e) => e.payload.state);
    expect(states).not.toContain('fault');
    expect(
      s.events['runtime.error'].filter((e) => e.payload.code === 'runtime.estop_incomplete'),
    ).toHaveLength(0);
  }

  async function resetChain(s: Setup): Promise<void> {
    s.m1.calls.length = 0;
    await s.clock.drive(s.rt.reset());
    expect(s.m1.calls).toEqual(['emergencyTorqueOff', 'resume', 'clearFault']);
    expect(await s.rt.getState()).toBe('idle');
  }

  it('TM.9.entry.so101_release: SO-101, đọc điểm tựa lỗi sau configure → phiên không mở, torque follower nhả (đổi hành vi có chủ đích)', async () => {
    const clock = new VirtualClock();
    const h = harness(clock);
    const rt = new Runtime(h.deps);
    await connectArm(clock, rt, h, 'leader');
    await connectArm(clock, rt, h, 'follower');
    const orig = h.follower.readState.bind(h.follower);
    let first = true;
    h.follower.readState = async () => {
      if (!first) return orig();
      first = false;
      await clock.sleepUntil(clock.now() + 3);
      throw timeout();
    };
    const e = await err(rt.startTeleop({ map: MAP, fps: 30 }), clock);
    expect(e.code).toBe('bus.timeout');
    expect(await rt.getState()).toBe('idle');
    expect(h.follower.torque).toBe(false);
    expect(rt.armInfo('follower')!.torque).toBe(false);
  });

  it('TM.9.entry.estop_sync: dừng khẩn ngay lúc đọc điểm tựa ném lỗi thường (trước abortEntry) → estopped, không nhả lần hai', async () => {
    const s = setup();
    await ready(s);
    let stopping: Promise<void> = Promise.resolve();
    failAnchor(s, {
      code: 'bus.timeout',
      during: () => {
        stopping = s.rt.estop();
      },
    });
    const t = s.clock.now();
    const e = await err(s.rt.startTeleop({ map: LEFT_MAP, fps: 30 }), s.clock);
    await s.clock.drive(stopping);
    expect(e.code).toBe('bus.timeout');
    expect(await s.rt.getState()).toBe('estopped');
    noFaultAfter(s, t);
    expect(s.m1.torqueOn()).toHaveLength(0);
    expect(s.rt.armInfo('follower')!.torque).toBe(false);
    await resetChain(s);
  });

  it('TM.9.entry.estop_in_release: dừng khẩn chen giữa lúc abortEntry nhả torque → estopped, không estop_incomplete', async () => {
    const s = setup();
    await ready(s);
    failAnchor(s, { code: 'bus.timeout' });
    const set = s.m1.setTorque.bind(s.m1);
    let stopping: Promise<void> | null = null;
    let fired = false;
    s.m1.setTorque = (on) => {
      // lần nhả của abortEntry: dừng khẩn bấm ngay lúc gói tắt đang đi
      if (!on && !fired && s.m1.torqueOn().length > 0) {
        fired = true;
        stopping = s.rt.estop();
      }
      return set(on);
    };
    const t = s.clock.now();
    const e = await err(s.rt.startTeleop({ map: LEFT_MAP, fps: 30 }), s.clock);
    expect(stopping).not.toBeNull();
    await s.clock.drive(stopping!);
    expect(e.code).toBe('bus.timeout');
    expect(await s.rt.getState()).toBe('estopped');
    noFaultAfter(s, t);
    expect(s.m1.torqueOn()).toHaveLength(0);
    expect(s.rt.armInfo('follower')!.torque).toBe(false);
    await resetChain(s);
  });

  it('TM.9.entry.estop_after_readback: nhả không có hiệu lực, dừng khẩn tới ngay sau lần đọc lại → báo cáo đường khẩn thắng, không estop_incomplete', async () => {
    const s = setup();
    await ready(s);
    failAnchor(s, { code: 'bus.timeout' });
    s.m1.ignoreTorqueOff = true;
    const read = s.m1.readTorque.bind(s.m1);
    const set = s.m1.setTorque.bind(s.m1);
    let released = false;
    s.m1.setTorque = (on) => {
      if (!on) released = true;
      return set(on);
    };
    let stopping: Promise<void> | null = null;
    s.m1.readTorque = async () => {
      const v = await read();
      // lần đọc lại sau nhả của abortEntry (servo nuốt gói tắt nên còn bật): dừng khẩn tới trước khi runtime xét
      if (released && v && stopping === null) stopping = s.rt.estop();
      return v;
    };
    const t = s.clock.now();
    // rollout: chỉ follower được configure, nên lượt nhả chỉ có tay này (leader không che kết quả)
    const e = await err(
      s.rt.startSourceRollout({ fps: 30, source: () => ({ 'left_pan.pos': 1 }) }),
      s.clock,
    );
    expect(stopping).not.toBeNull();
    await s.clock.drive(stopping!);
    expect(e.code).toBe('bus.timeout');
    expect(await s.rt.getState()).toBe('estopped');
    noFaultAfter(s, t);
    // đường khẩn tắt đủ servo (đường khẩn giả không bị ignoreTorqueOff)
    expect(s.m1.torqueOn()).toHaveLength(0);
    expect(s.rt.armInfo('follower')!.torque).toBe(false);
  });

  it('TM.9.entry.estop_device_sync: lỗi cặp ở điểm tựa, dừng khẩn bấm trước khi abortEntry chạy → estopped, không fault; reset đủ chuỗi', async () => {
    const s = setup();
    await ready(s);
    let stopping: Promise<void> = Promise.resolve();
    failAnchor(s, {
      code: 'hal.pair_mismatch',
      during: () => {
        stopping = s.rt.estop();
      },
    });
    s.m1.calls.length = 0;
    const t = s.clock.now();
    const e = await err(s.rt.startTeleop({ map: SYM_MAP, fps: 30 }), s.clock);
    await s.clock.drive(stopping);
    expect(e.code).toBe('hal.pair_mismatch');
    expect(await s.rt.getState()).toBe('estopped');
    // abortEntry không gửi thêm đường khẩn nào khi dừng khẩn đã lo (một lần, của estop)
    expect(s.m1.calls.filter((c) => c === 'emergencyTorqueOff')).toHaveLength(1);
    noFaultAfter(s, t);
    expect(s.m1.torqueOn()).toHaveLength(0);
    await resetChain(s);
    expect(s.m1.fault).toBeNull();
  });

  it('TM.9.entry.estop_device_done: dừng khẩn xong trọn trước khi abortEntry xét lỗi cặp → vẫn estopped, abortEntry không kéo về fault', async () => {
    const s = setup();
    await ready(s);
    failAnchor(s, { code: 'hal.pair_mismatch', during: () => s.rt.estop() });
    s.m1.calls.length = 0;
    const t = s.clock.now();
    const e = await err(s.rt.startTeleop({ map: SYM_MAP, fps: 30 }), s.clock);
    expect(e.code).toBe('hal.pair_mismatch');
    expect(await s.rt.getState()).toBe('estopped');
    // abortEntry không gửi thêm đường khẩn nào khi dừng khẩn đã lo (một lần, của estop)
    expect(s.m1.calls.filter((c) => c === 'emergencyTorqueOff')).toHaveLength(1);
    noFaultAfter(s, t);
    await resetChain(s);
  });

  it('TM.9.entry.estop_in_device_path: dừng khẩn chen giữa đường khẩn của abortEntry (lỗi cặp) → estopped; reset đủ chuỗi', async () => {
    const s = setup();
    await ready(s);
    failAnchor(s, { code: 'hal.pair_mismatch' });
    const eto = s.m1.emergencyTorqueOff.bind(s.m1);
    let stopping: Promise<void> | null = null;
    let fired = false;
    s.m1.emergencyTorqueOff = () => {
      const r = eto();
      if (!fired) {
        fired = true;
        stopping = s.rt.estop();
      }
      return r;
    };
    const e = await err(s.rt.startTeleop({ map: SYM_MAP, fps: 30 }), s.clock);
    expect(stopping).not.toBeNull();
    await s.clock.drive(stopping!);
    expect(e.code).toBe('hal.pair_mismatch');
    // abortEntry đã vào fault trước khi dừng khẩn tới; dừng khẩn xác nhận thì vào estopped
    expect(await s.rt.getState()).toBe('estopped');
    expect(
      s.events['runtime.error'].filter((x) => x.payload.code === 'runtime.estop_incomplete'),
    ).toHaveLength(0);
    expect(s.m1.torqueOn()).toHaveLength(0);
    await resetChain(s);
    expect(s.m1.fault).toBeNull();
  });
});
