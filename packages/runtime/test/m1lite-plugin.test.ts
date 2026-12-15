// SPDX-License-Identifier: Apache-2.0
// ML.1 (phần runtime): `checkPluginSupport` nhận `command`, `key`, `base`, `lift` của bản gọn và kiểm giá trị, sai thì
// từ chối plugin (fail closed); plugin SO-101, fake7, `faibot_m1` vẫn qua không sửa; đế/lift không khai là khoá ở biên
// lệnh. Chỉ kiểm hàm thuần, không chạy vòng điều khiển (lane runtime làm sau).
import type {
  ArmDevice,
  ArmPlugin,
  BaseCapabilities,
  ContractError,
  JointSpec,
  LiftCapabilities,
} from '@faibotic/contracts';
import { VIRTUAL_MOTOR_ID } from '@faibotic/contracts';
import { createFake7Plugin, createM1Plugin, createSo101Plugin } from '@faibotic/hal';
import { describe, expect, it } from 'vitest';
import {
  MOTION_CAPS,
  checkPluginSupport,
  constrainBounds,
  deviceCommandBounds,
  hasExtraServos,
  isJointLocked,
  jointKeyOf,
  servoNamesOf,
} from '../src/device.ts';
import { toContractError } from '../src/errors.ts';
import { compileJointMap } from '../src/jointmap.ts';

const ARM = ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'];

function armJoints(side: 'left' | 'right', bus: string, first: number): JointSpec[] {
  return ARM.map((m, i) => ({
    name: `arm_${side}_${m}`,
    motorId: first + i,
    model: 'sts3215',
    norm: m === 'gripper' ? ('range_0_100' as const) : ('degrees' as const),
    bus,
  }));
}

const velocity = (name: 'x' | 'y' | 'theta'): JointSpec => ({
  name,
  motorId: VIRTUAL_MOTOR_ID,
  model: 'virtual',
  norm: 'degrees',
  command: 'velocity',
  key: `${name}.vel`,
});

const LIFT_JOINT: JointSpec = {
  name: 'lift_axis',
  motorId: 11,
  model: 'sts3215',
  norm: 'degrees',
  bus: 'left',
  key: 'lift_axis.height_mm',
};

const WHEELS = [
  { name: 'base_left_wheel', motorId: 7, model: 'sts3215', bus: 'left' },
  { name: 'base_back_wheel', motorId: 8, model: 'sts3215', bus: 'left' },
  { name: 'base_right_wheel', motorId: 9, model: 'sts3215', bus: 'left' },
];

const BASE: BaseCapabilities = {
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
      upToHeightMm: 200,
      linearMps: 0.3,
      angularDps: 90,
      linearAccelMps2: 0.5,
      angularAccelDps2: 180,
    },
    {
      upToHeightMm: 600,
      linearMps: 0.15,
      angularDps: 45,
      linearAccelMps2: 0.25,
      angularAccelDps2: 90,
    },
  ],
  accelerationReg: 50,
  watchdogMs: 250,
};

const LIFT: LiftCapabilities = {
  minMm: 0,
  maxMm: 600,
  maxLeadMm: 50,
  stepMmPerTick: 5,
  homingTimeoutMs: 30_000,
};

interface LiteOptions {
  readonly base?: unknown;
  readonly lift?: unknown;
  readonly joints?: readonly JointSpec[];
  readonly auxServos?: unknown;
}

/** Plugin bản gọn giả: 16 khớp (2 × 5+1, đế 3, lift 1), 3 bánh ở `auxServos`. */
function litePlugin(o: LiteOptions = {}): ArmPlugin {
  const caps: Record<string, unknown> = {
    torqueControl: false,
    autoCalibrate: false,
    backdrivable: true,
    buses: ['left', 'right'],
    hotIoTimeoutMs: 12,
  };
  if ('base' in o) {
    if (o.base !== undefined) caps['base'] = o.base;
  } else caps['base'] = BASE;
  if ('lift' in o) {
    if (o.lift !== undefined) caps['lift'] = o.lift;
  } else caps['lift'] = LIFT;
  const aux = 'auxServos' in o ? o.auxServos : WHEELS;
  return {
    ...(aux === undefined ? {} : { auxServos: aux as NonNullable<ArmPlugin['auxServos']> }),
    pluginApiVersion: 1,
    type: 'faibot_m1_lite',
    joints: o.joints ?? [
      ...armJoints('left', 'left', 1),
      ...armJoints('right', 'right', 1),
      velocity('x'),
      velocity('y'),
      velocity('theta'),
      LIFT_JOINT,
    ],
    capabilities: caps as unknown as ArmPlugin['capabilities'],
    connect: () => Promise.reject(new Error('không dùng')),
    calibration: {
      steps: [],
      runStep: () => Promise.resolve(),
      stopRecording: () => Promise.resolve(),
      finish: () => Promise.resolve({}),
      cancel: () => Promise.resolve(),
      validate: () => [],
    },
  };
}

/** Thiết bị giả đủ hàm cho mọi nhánh kiểm của `checkPluginSupport`. */
const DEVICE = {
  useDeviceCalibration: () => Promise.resolve(),
  commandBounds: () => ({}),
  homeLift: () => Promise.resolve(),
  liftHomed: () => false,
} as unknown as ArmDevice;

function rejectField(plugin: ArmPlugin): string {
  try {
    checkPluginSupport(plugin, DEVICE);
  } catch (e) {
    const c: ContractError = toContractError(e);
    expect(c.code).toBe('runtime.invalid_argument');
    return String(c.detail?.['field']);
  }
  throw new Error('plugin không bị từ chối');
}

const step0 = BASE.limits[0];
const withStep = (patch: Record<string, unknown>): BaseCapabilities =>
  ({ ...BASE, limits: [{ ...step0, ...patch }, BASE.limits[1]] }) as unknown as BaseCapabilities;
const withBase = (patch: Record<string, unknown>): unknown => ({ ...BASE, ...patch });
const withLift = (patch: Record<string, unknown>): unknown => ({ ...LIFT, ...patch });
const without = (o: object, k: string): unknown => {
  const c: Record<string, unknown> = { ...o };
  delete c[k];
  return c;
};

describe('ML.1 plugin cũ qua không sửa', () => {
  const m1 = createM1Plugin();
  const cases: [string, ArmPlugin][] = [
    ['so101_follower', createSo101Plugin('follower')],
    ['so101_leader', createSo101Plugin('leader')],
    ['fake7', createFake7Plugin('follower')],
    ['faibot_m1', m1],
  ];
  for (const [name, plugin] of cases) {
    it(`ML.1.compat.${name}: checkPluginSupport không ném; khoá đầy đủ = <khớp>.pos; không khớp nào bị khoá thêm`, () => {
      expect(() => checkPluginSupport(plugin, DEVICE)).not.toThrow();
      for (const j of plugin.joints) {
        expect(jointKeyOf(j)).toBe(`${j.name}.pos`);
        expect(isJointLocked(plugin.capabilities, j)).toBe(j.locked === true);
      }
    });
  }

  it('ML.1.compat.extra: hasExtraServos giữ kết quả cũ (SO-101 không, M1 có)', () => {
    expect(hasExtraServos(createSo101Plugin('follower'))).toBe(false);
    expect(hasExtraServos(createFake7Plugin('follower'))).toBe(false);
    expect(hasExtraServos(m1)).toBe(true);
  });
});

describe('ML.1 plugin bản gọn hợp lệ', () => {
  it('ML.1.lite.ok: 16 khớp có base, lift nhận được; khoá đầy đủ đúng thứ tự', () => {
    const p = litePlugin();
    expect(() => checkPluginSupport(p, DEVICE)).not.toThrow();
    expect(p.joints.map(jointKeyOf).slice(12)).toEqual([
      'x.vel',
      'y.vel',
      'theta.vel',
      'lift_axis.height_mm',
    ]);
    expect(p.joints).toHaveLength(16);
  });

  it('ML.1.lite.servos: trục đế ảo không có servo; bánh nằm trong danh sách servo cho dừng khẩn', () => {
    const p = litePlugin();
    const names = servoNamesOf(p);
    expect(names).toHaveLength(16); // 12 tay + lift + 3 bánh
    expect(names).not.toContain('x');
    for (const w of WHEELS) expect(names).toContain(w.name);
    // Số servo trùng số khớp nhưng tên khác: vẫn báo theo servo.
    expect(hasExtraServos(p)).toBe(true);
  });

  it('ML.1.lite.locked_default: không khai base/lift thì vẫn nạp được, trục đế và lift bị khoá', () => {
    const p = litePlugin({ base: undefined, lift: undefined });
    expect(() => checkPluginSupport(p, DEVICE)).not.toThrow();
    const locked = p.joints.filter((j) => isJointLocked(p.capabilities, j)).map(jointKeyOf);
    expect(locked).toEqual(['x.vel', 'y.vel', 'theta.vel', 'lift_axis.height_mm']);
    const withAll = litePlugin();
    expect(withAll.joints.filter((j) => isJointLocked(withAll.capabilities, j))).toHaveLength(0);
  });

  it('ML.1.lite.watchdog_default: watchdogMs vắng vẫn hợp lệ', () => {
    expect(() =>
      checkPluginSupport(litePlugin({ base: without(BASE, 'watchdogMs') }), DEVICE),
    ).not.toThrow();
  });

  it('ML.1.lite.bounds: biên lệnh theo khoá đầy đủ; trục đế, lift khoá và khoá .pos giả đều bị từ chối', () => {
    const p = litePlugin({ lift: undefined });
    const keys = ['arm_left_gripper.pos', 'x.vel', 'x.pos', 'lift_axis.height_mm', 'lift_axis.pos'];
    const table = () => ({
      'arm_left_gripper.pos': { min: 0, max: 100 },
      'x.vel': { min: -1, max: 1 },
      'x.pos': { min: -1, max: 1 },
      'lift_axis.height_mm': { min: 0, max: 600 },
      'lift_axis.pos': { min: 0, max: 600 },
    });
    const r = deviceCommandBounds(p, table, keys);
    expect(Object.keys(r.bounds)).toEqual(['arm_left_gripper.pos']);
    expect(r.rejected).toEqual(keys.slice(1));
    // Có lift: khớp lift nhận biên theo mm; trục đế vẫn không đi qua biên vị trí.
    const q = deviceCommandBounds(litePlugin(), table, keys);
    expect(Object.keys(q.bounds)).toEqual(['arm_left_gripper.pos', 'lift_axis.height_mm']);
    // Đường không có commandBounds: luôn kẹp (enforce), cùng quy tắc.
    const c = constrainBounds(p, null, keys);
    expect(c.enforce).toBe(true);
    expect(c.rejected).toEqual(keys.slice(1));
  });
});

describe('ML.1 plugin bản gọn sai bị từ chối (fail closed)', () => {
  const cases: [string, LiteOptions, string][] = [
    // base: số không hữu hạn, âm, 0, vượt trần, sai kiểu
    ['base.wheelRadiusM NaN', { base: withBase({ wheelRadiusM: NaN }) }, 'capabilities.base'],
    ['base.wheelRadiusM âm', { base: withBase({ wheelRadiusM: -0.05 }) }, 'capabilities.base'],
    [
      'base.wheelRadiusM vượt trần (nhầm mm)',
      { base: withBase({ wheelRadiusM: 50 }) },
      'capabilities.base',
    ],
    [
      'base.baseRadiusM Infinity',
      { base: withBase({ baseRadiusM: Infinity }) },
      'capabilities.base',
    ],
    ['base.maxWheelRaw 0', { base: withBase({ maxWheelRaw: 0 }) }, 'capabilities.base'],
    [
      'base.maxWheelRaw không nguyên',
      { base: withBase({ maxWheelRaw: 30.5 }) },
      'capabilities.base',
    ],
    ['base.maxWheelRaw vượt trần', { base: withBase({ maxWheelRaw: 5000 }) }, 'capabilities.base'],
    ['base.accelerationReg 0', { base: withBase({ accelerationReg: 0 }) }, 'capabilities.base'],
    ['base.accelerationReg 255', { base: withBase({ accelerationReg: 255 }) }, 'capabilities.base'],
    [
      'base.accelerationReg chuỗi',
      { base: withBase({ accelerationReg: '50' }) },
      'capabilities.base',
    ],
    ['base.watchdogMs 0', { base: withBase({ watchdogMs: 0 }) }, 'capabilities.base'],
    ['base.watchdogMs âm', { base: withBase({ watchdogMs: -250 }) }, 'capabilities.base'],
    ['base.watchdogMs vượt 500', { base: withBase({ watchdogMs: 1000 }) }, 'capabilities.base'],
    ['base.watchdogMs NaN', { base: withBase({ watchdogMs: NaN }) }, 'capabilities.base'],
    // base: thiếu trường bắt buộc, trường lạ
    ['base thiếu limits', { base: without(BASE, 'limits') }, 'capabilities.base'],
    ['base thiếu accelerationReg', { base: without(BASE, 'accelerationReg') }, 'capabilities.base'],
    ['base thiếu wheels', { base: without(BASE, 'wheels') }, 'capabilities.base'],
    ['base thiếu wheelRadiusM', { base: without(BASE, 'wheelRadiusM') }, 'capabilities.base'],
    ['base thiếu maxWheelRaw', { base: without(BASE, 'maxWheelRaw') }, 'capabilities.base'],
    ['base trường lạ', { base: withBase({ enabled: true }) }, 'capabilities.base.enabled'],
    ['base không phải object', { base: 1 }, 'capabilities.base'],
    ['base null', { base: null }, 'capabilities.base'],
    // bánh
    [
      'base.wheels 2 bánh',
      { base: withBase({ wheels: BASE.wheels.slice(0, 2) }) },
      'capabilities.base',
    ],
    [
      'bánh không có trong auxServos',
      {
        base: withBase({
          wheels: [...BASE.wheels.slice(0, 2), { servo: 'wheel_x', angleDeg: 30 }],
        }),
      },
      'capabilities.base.wheels.2',
    ],
    [
      'bánh lặp',
      { base: withBase({ wheels: [BASE.wheels[0], BASE.wheels[0], BASE.wheels[2]] }) },
      'capabilities.base.wheels.1',
    ],
    [
      'bánh angleDeg NaN',
      {
        base: withBase({ wheels: [{ ...BASE.wheels[0], angleDeg: NaN }, ...BASE.wheels.slice(1)] }),
      },
      'capabilities.base.wheels.0',
    ],
    [
      'bánh trường lạ',
      {
        base: withBase({ wheels: [{ ...BASE.wheels[0], radius: 1 }, ...BASE.wheels.slice(1)] }),
      },
      'capabilities.base.wheels.0.radius',
    ],
    ['khai base mà không có auxServos', { auxServos: undefined }, 'capabilities.base.wheels.0'],
    // bảng trần
    ['limits rỗng', { base: withBase({ limits: [] }) }, 'capabilities.base'],
    ['limits.linearMps NaN', { base: withStep({ linearMps: NaN }) }, 'capabilities.base.limits.0'],
    ['limits.linearMps âm', { base: withStep({ linearMps: -0.3 }) }, 'capabilities.base.limits.0'],
    ['limits.linearMps 0', { base: withStep({ linearMps: 0 }) }, 'capabilities.base.limits.0'],
    [
      'limits.linearMps vượt trần (nhầm mm/s)',
      { base: withStep({ linearMps: 300 }) },
      'capabilities.base.limits.0',
    ],
    [
      'limits.angularDps vượt trần',
      { base: withStep({ angularDps: 360 }) },
      'capabilities.base.limits.0',
    ],
    [
      'limits.linearAccelMps2 Infinity',
      { base: withStep({ linearAccelMps2: Infinity }) },
      'capabilities.base.limits.0',
    ],
    [
      'limits.angularAccelDps2 âm',
      { base: withStep({ angularAccelDps2: -1 }) },
      'capabilities.base.limits.0',
    ],
    [
      'limits thiếu trần gia tốc',
      { base: withBase({ limits: [without(step0, 'linearAccelMps2'), BASE.limits[1]] }) },
      'capabilities.base.limits.0',
    ],
    [
      'limits.upToHeightMm âm',
      { base: withStep({ upToHeightMm: -1 }) },
      'capabilities.base.limits.0',
    ],
    [
      'limits.upToHeightMm không tăng dần',
      { base: withStep({ upToHeightMm: 600 }) },
      'capabilities.base.limits.1',
    ],
    [
      'trần tăng khi lift cao hơn',
      {
        base: withBase({
          limits: [step0, { ...BASE.limits[1], linearMps: 0.5 }],
        }),
      },
      'capabilities.base.limits.1',
    ],
    ['bảng trần không phủ tới lift.maxMm', { lift: withLift({ maxMm: 800 }) }, 'capabilities.base'],
    [
      'limits trường lạ',
      { base: withStep({ heightMm: 1 }) },
      'capabilities.base.limits.0.heightMm',
    ],
    [
      'limits quá dài',
      {
        base: withBase({
          limits: Array.from({ length: MOTION_CAPS.baseLimitSteps + 1 }, (_, i) => ({
            ...step0,
            upToHeightMm: i * 10,
          })),
        }),
      },
      'capabilities.base',
    ],
    // lift
    ['lift.minMm âm', { lift: withLift({ minMm: -10 }) }, 'capabilities.lift'],
    ['lift.minMm NaN', { lift: withLift({ minMm: NaN }) }, 'capabilities.lift'],
    ['lift.maxMm ≤ minMm', { lift: withLift({ minMm: 600, maxMm: 600 }) }, 'capabilities.lift'],
    ['lift.maxMm Infinity', { lift: withLift({ maxMm: Infinity }) }, 'capabilities.lift'],
    ['lift.maxMm vượt trần', { lift: withLift({ maxMm: 5000 }) }, 'capabilities.lift'],
    ['lift.maxLeadMm 0', { lift: withLift({ maxLeadMm: 0 }) }, 'capabilities.lift'],
    ['lift.maxLeadMm vượt 50', { lift: withLift({ maxLeadMm: 60 }) }, 'capabilities.lift'],
    ['lift.stepMmPerTick âm', { lift: withLift({ stepMmPerTick: -5 }) }, 'capabilities.lift'],
    [
      'lift.stepMmPerTick vượt trần',
      { lift: withLift({ stepMmPerTick: 50 }) },
      'capabilities.lift',
    ],
    ['lift.homingTimeoutMs NaN', { lift: withLift({ homingTimeoutMs: NaN }) }, 'capabilities.lift'],
    [
      'lift.homingTimeoutMs vượt trần',
      { lift: withLift({ homingTimeoutMs: 600_000 }) },
      'capabilities.lift',
    ],
    ['lift thiếu homingTimeoutMs', { lift: without(LIFT, 'homingTimeoutMs') }, 'capabilities.lift'],
    ['lift thiếu maxLeadMm', { lift: without(LIFT, 'maxLeadMm') }, 'capabilities.lift'],
    ['lift thiếu minMm', { lift: without(LIFT, 'minMm') }, 'capabilities.lift'],
    ['lift trường lạ', { lift: withLift({ brake: true }) }, 'capabilities.lift.brake'],
    ['lift không phải object', { lift: 'up' }, 'capabilities.lift'],
  ];
  for (const [name, o, field] of cases) {
    it(`ML.1.reject: ${name} → runtime.invalid_argument field=${field}`, () => {
      expect(rejectField(litePlugin(o))).toBe(field);
    });
  }

  const base16 = (): JointSpec[] => [
    ...armJoints('left', 'left', 1),
    ...armJoints('right', 'right', 1),
    velocity('x'),
    velocity('y'),
    velocity('theta'),
    LIFT_JOINT,
  ];
  const replace = (key: string, j: JointSpec): JointSpec[] =>
    base16().map((x) => (jointKeyOf(x) === key ? j : x));
  const jointCases: [string, JointSpec[], LiteOptions, string][] = [
    // Khoá = tên + hậu tố, nên khoá trùng kéo theo tên trùng: khớp có servo bị bắt ở tên servo, trục ảo ở khoá.
    [
      'khoá trùng giữa hai khớp vị trí (key tường minh trùng mặc định)',
      [
        ...base16(),
        { ...LIFT_JOINT, name: 'arm_left_gripper', key: 'arm_left_gripper.pos', motorId: 12 },
      ],
      {},
      'joints.arm_left_gripper.servos.0',
    ],
    ['khoá trùng giữa hai trục vận tốc', [...base16(), velocity('x')], {}, 'joints.x'],
    [
      'key không bắt đầu bằng tên khớp',
      replace('lift_axis.height_mm', { ...LIFT_JOINT, key: 'lift.height_mm' }),
      {},
      'joints.lift_axis',
    ],
    [
      'key hậu tố lạ',
      replace('lift_axis.height_mm', { ...LIFT_JOINT, key: 'lift_axis.height_m' }),
      {},
      'joints.lift_axis',
    ],
    [
      'key không phải chuỗi',
      replace('lift_axis.height_mm', { ...LIFT_JOINT, key: 5 as unknown as string }),
      {},
      'joints.lift_axis',
    ],
    [
      'command lạ',
      replace('x.vel', { ...velocity('x'), command: 'torque' as unknown as 'velocity' }),
      {},
      'joints.x',
    ],
    [
      'khoá .vel mà command vị trí',
      replace('x.vel', { ...velocity('x'), command: 'position' }),
      {},
      'joints.x',
    ],
    [
      'khoá .vel mà không khai command',
      replace('x.vel', { name: 'x', motorId: 20, model: 'sts3215', norm: 'degrees', key: 'x.vel' }),
      {},
      'joints.x',
    ],
    [
      'khớp vận tốc ngoài x/y/theta',
      [...base16(), { ...velocity('x'), name: 'z', key: 'z.vel' }],
      {},
      'joints.z',
    ],
    [
      'khớp vận tốc không có key (mặc định .pos)',
      replace('x.vel', {
        name: 'x',
        motorId: VIRTUAL_MOTOR_ID,
        model: 'virtual',
        norm: 'degrees',
        command: 'velocity',
      }),
      {},
      'joints.x',
    ],
    [
      'khớp vận tốc có motorId thật',
      replace('x.vel', { ...velocity('x'), motorId: 7 }),
      {},
      'joints.x',
    ],
    ['khớp vận tốc có bus', replace('x.vel', { ...velocity('x'), bus: 'left' }), {}, 'joints.x'],
    [
      'khớp vận tốc có limits',
      replace('x.vel', { ...velocity('x'), limits: { min: -1, max: 1 } }),
      {},
      'joints.x',
    ],
    [
      'khớp vận tốc có servos',
      replace('x.vel', { ...velocity('x'), servos: [WHEELS[0]!] }),
      {},
      'joints.x',
    ],
    [
      'khớp vị trí dùng VIRTUAL_MOTOR_ID',
      replace('lift_axis.height_mm', { ...LIFT_JOINT, motorId: VIRTUAL_MOTOR_ID }),
      {},
      'joints.lift_axis.servos.0',
    ],
    ['thiếu một trục đế (chỉ x, y)', base16().filter((j) => j.name !== 'theta'), {}, 'joints'],
    [
      'khai base mà không có trục đế',
      base16().filter((j) => j.command !== 'velocity'),
      {},
      'capabilities.base',
    ],
    [
      'hai khớp .height_mm',
      [...base16(), { ...LIFT_JOINT, name: 'lift_b', key: 'lift_b.height_mm', motorId: 12 }],
      {},
      'joints',
    ],
    [
      'khai lift mà không có khớp .height_mm',
      base16().filter((j) => j.name !== 'lift_axis'),
      {},
      'capabilities.lift',
    ],
    [
      'khai lift mà khớp lift locked',
      replace('lift_axis.height_mm', { ...LIFT_JOINT, locked: true }),
      {},
      'capabilities.lift',
    ],
    [
      'khoá .height_mm mà command vận tốc',
      replace('lift_axis.height_mm', { ...LIFT_JOINT, command: 'velocity' }),
      {},
      'joints.lift_axis',
    ],
  ];
  for (const [name, joints, o, field] of jointCases) {
    it(`ML.1.reject_joint: ${name} → runtime.invalid_argument field=${field}`, () => {
      expect(rejectField(litePlugin({ ...o, joints }))).toBe(field);
    });
  }

  it('ML.1.reject.caps_table: trần cứng của runtime là số hữu hạn dương, có lý do trong code', () => {
    for (const [k, v] of Object.entries(MOTION_CAPS)) {
      expect(Number.isFinite(v) && v > 0, k).toBe(true);
    }
    expect(MOTION_CAPS.liftLeadMm).toBe(50);
    expect(MOTION_CAPS.watchdogMs).toBeGreaterThanOrEqual(250);
  });
});

describe('ML.1 bảng ghép có trường bản gọn: runtime đã hỗ trợ (lane m1lite-runtime)', () => {
  const leader = createSo101Plugin('leader');
  const follower = createSo101Plugin('follower');
  const rule = { leader: 'elbow_flex', follower: 'elbow_flex', scale: 1, offset: 0 };
  const base = { leaderType: leader.type, followerType: follower.type, rules: [rule] };
  const code = (map: unknown, second: ArmPlugin | null = null): string => {
    try {
      compileJointMap(map as Parameters<typeof compileJointMap>[0], leader, follower, second);
    } catch (e) {
      return toContractError(e).code;
    }
    return 'ok';
  };
  it('ML.1.map.ok: bảng cũ vẫn qua', () => {
    expect(code(base)).toBe('ok');
  });
  it('ML.1.map.motion: khớp vừa ở rules vừa ở motion → invalid; chỉ ở motion → qua', () => {
    expect(code({ ...base, motion: ['elbow_flex'] })).toBe('runtime.invalid_joint_map');
    expect(code({ ...base, motion: ['wrist_flex'] })).toBe('ok');
  });
  it('ML.1.map.leader_arm: primary qua; second khi chưa nối leader thứ hai → invalid; nối rồi → qua', () => {
    expect(code({ ...base, rules: [{ ...rule, leaderArm: 'primary' }] })).toBe('ok');
    expect(code({ ...base, rules: [{ ...rule, leaderArm: 'second' }] })).toBe(
      'runtime.invalid_joint_map',
    );
    expect(code({ ...base, rules: [{ ...rule, leaderArm: 'second' }] }, leader)).toBe('ok');
    expect(code({ ...base, rules: [{ ...rule, leaderArm: 'third' }] }, leader)).toBe(
      'runtime.invalid_joint_map',
    );
  });
});
