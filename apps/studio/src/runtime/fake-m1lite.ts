// SPDX-License-Identifier: Apache-2.0
// Faibot M1 bản gọn giả (`faibot_m1_lite`) cho runtime giả của Platform, khi plugin và runtime thật của bản gọn chưa gộp:
// mô tả tay như plugin sẽ khai qua `describeArm` (16 khớp: 12 khớp tay 5+1, ba trục vận tốc đế ảo, lift theo mm), servo
// lấy từ file cấu hình servo mẫu của plugin (`packages/hal/src/plugins/m1-lite/layouts/*.json`; test
// `fake-m1lite-parity.test.ts` giữ bản chép này trùng file), calibration LeRobot kiểu SO-101 cho mọi servo tay (cả servo
// B khi ghép đôi) và 3 bánh (offset 0, 0–4095 như LeKiwi). Không phải trọng tài về số học: giới hạn mềm và trần đế ở
// đây là số giả để giao diện chạy, không phải số của robot.
import type {
  ArmCapabilities,
  ArmDescription,
  BaseCapabilities,
  JointSpec,
  LeRobotCalibration,
  LiftCapabilities,
  MotorCalibration,
  ServoRef,
} from '@faibotic/contracts';
import { VIRTUAL_MOTOR_ID } from '@faibotic/contracts';
import { M1_LITE_TRAM_BAN_TYPE, M1_LITE_TYPE, type M1LiteStation } from './m1lite.ts';

/** Hai cấu hình servo mẫu của plugin: đơn (mặc định, đã chốt) và ghép đôi vai, khuỷu (tuỳ chọn). */
export type M1LiteLayoutName = 'single' | 'paired';

/** Biến thể robot giả: cấu hình servo, có khai `base` (đế có trần) hay không. */
export interface M1LiteVariant {
  readonly layout: M1LiteLayoutName;
  readonly base: boolean;
  /** Plugin không khai `capabilities.lift` (lift khoá, cột lift ghi 0). Vắng: lift mở, phải về gốc. */
  readonly liftLocked?: boolean;
}

/** Mặc định như plugin sẽ giao lúc đầu: servo đơn, chưa có trần đế (đế khoá). */
export const DEFAULT_M1_LITE_VARIANT: M1LiteVariant = { layout: 'single', base: false };

const SIDES = ['left', 'right'] as const;
const ARM = ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'];
/** ID servo A mỗi tay theo file mẫu (ID 5 bỏ trống: `wrist_yaw` của AlohaMini, đã khoá cơ khí ở bản 5+1). */
const ARM_ID: Readonly<Record<string, number>> = {
  shoulder_pan: 1,
  shoulder_lift: 2,
  elbow_flex: 3,
  wrist_flex: 4,
  wrist_roll: 6,
  gripper: 7,
};
/** Servo B của khớp ghép đôi (file `paired.json`): cùng bus, cùng model, ngược chiều. */
const PAIR_B_ID: Readonly<Record<string, number>> = { shoulder_lift: 12, elbow_flex: 13 };
const modelOf = (j: string): string =>
  j === 'shoulder_pan' || j === 'shoulder_lift' || j === 'elbow_flex' ? 'sts3095' : 'sts3215';

/** Giới hạn mềm giả (độ; kẹp %), chỉ để giao diện có biên. Số thật đến từ CAD v0.5 qua lệnh đồng bộ. */
const LIMITS: Readonly<Record<string, readonly [number, number]>> = {
  shoulder_pan: [-70, 70],
  shoulder_lift: [-80, 48],
  elbow_flex: [-10, 120],
  wrist_flex: [-77, 87],
  wrist_roll: [-160, 160],
  gripper: [0, 100],
};

/** Ba bánh (tên motor đế LeKiwi), bus trái ID 8–10; lift ID 11. */
export const M1_LITE_WHEELS: readonly ServoRef[] = [
  { name: 'base_left_wheel', motorId: 8, model: 'sts3215', bus: 'left' },
  { name: 'base_back_wheel', motorId: 9, model: 'sts3215', bus: 'left' },
  { name: 'base_right_wheel', motorId: 10, model: 'sts3215', bus: 'left' },
];

/** Trần đế giả cho biến thể có trần (cùng dạng số của test hợp đồng ML.1, không phải số robot). */
export const FAKE_BASE: BaseCapabilities = {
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

/** Lift giả: 0–600 mm, vượt độ cao đọc tối đa 50 mm, 5 mm mỗi tick. */
export const FAKE_LIFT: LiftCapabilities = {
  minMm: 0,
  maxMm: 600,
  maxLeadMm: 50,
  stepMmPerTick: 5,
  homingTimeoutMs: 30_000,
};

function armJoint(side: 'left' | 'right', j: string, layout: M1LiteLayoutName): JointSpec {
  const name = `arm_${side}_${j}`;
  const model = modelOf(j);
  const id = ARM_ID[j]!;
  const b = layout === 'paired' ? PAIR_B_ID[j] : undefined;
  const [min, max] = LIMITS[j]!;
  return {
    name,
    motorId: id,
    model,
    bus: side,
    norm: j === 'gripper' ? 'range_0_100' : 'degrees',
    limits: { min, max },
    servos:
      b === undefined
        ? [{ name, motorId: id, model, bus: side }]
        : [
            { name, motorId: id, model, bus: side },
            { name: `${name}_b`, motorId: b, model, bus: side, mirrored: true },
          ],
  };
}

const velocity = (name: string): JointSpec => ({
  name,
  motorId: VIRTUAL_MOTOR_ID,
  model: 'virtual',
  norm: 'degrees',
  command: 'velocity',
  key: `${name}.vel`,
});

/** 16 khớp theo thứ tự feature (12 khớp tay, `x`, `y`, `theta`, `lift_axis`). */
export function m1LiteJoints(
  layout: M1LiteLayoutName,
  station: M1LiteStation = 'di_dong',
): JointSpec[] {
  // Trạm bàn (docs/M1-LITE-lerobot.md mục 1.3): chỉ 12 khớp tay, không đế, không lift.
  if (station === 'tram_ban') return SIDES.flatMap((s) => ARM.map((j) => armJoint(s, j, layout)));
  return [
    ...SIDES.flatMap((s) => ARM.map((j) => armJoint(s, j, layout))),
    velocity('x'),
    velocity('y'),
    velocity('theta'),
    {
      name: 'lift_axis',
      motorId: 11,
      model: 'sts3095',
      bus: 'left',
      norm: 'degrees',
      key: 'lift_axis.height_mm',
      servos: [{ name: 'lift_axis', motorId: 11, model: 'sts3095', bus: 'left' }],
    },
  ];
}

export function m1LiteCapabilities(
  v: M1LiteVariant,
  station: M1LiteStation = 'di_dong',
): ArmCapabilities {
  if (station === 'tram_ban') {
    return {
      torqueControl: true,
      autoCalibrate: false,
      backdrivable: false,
      buses: ['left', 'right'],
      hotIoTimeoutMs: 12,
    };
  }
  return {
    torqueControl: true,
    autoCalibrate: false,
    backdrivable: false,
    buses: ['left', 'right'],
    hotIoTimeoutMs: 12,
    ...(v.liftLocked ? {} : { lift: FAKE_LIFT }),
    ...(v.base ? { base: FAKE_BASE } : {}),
  };
}

/** Mô tả tay như plugin khai qua `describeArm`. */
export function m1LiteDescription(
  v: M1LiteVariant,
  station: M1LiteStation = 'di_dong',
): Omit<ArmDescription, 'role'> {
  const tram = station === 'tram_ban';
  return {
    type: tram ? M1_LITE_TRAM_BAN_TYPE : M1_LITE_TYPE,
    joints: m1LiteJoints(v.layout, station),
    auxServos: tram ? [] : M1_LITE_WHEELS,
    capabilities: m1LiteCapabilities(v, station),
  };
}

/** Một mục trong file calibration LeRobot: servo tay (A, B) hoặc bánh. */
export interface M1LiteCalServo {
  readonly name: string;
  readonly id: number;
  /** `measure`: đặt giữa và quét hành trình; `full`: cố định 0–4095 (wrist_roll như SO-101); `wheel`: offset 0, 0–4095. */
  readonly kind: 'measure' | 'full' | 'wheel';
}

/**
 * Mục của file calibration LeRobot theo cấu hình: servo tay A, B (tên `<khớp>_b`), rồi 3 bánh; lift không có. Trạm bàn:
 * chỉ servo tay (cùng thư mục calibration chung với robot di động, giữ mục bánh có sẵn là việc của Platform).
 */
export function m1LiteCalServos(
  layout: M1LiteLayoutName,
  station: M1LiteStation = 'di_dong',
): M1LiteCalServo[] {
  const arm = m1LiteJoints(layout).filter((j) => j.name.startsWith('arm_'));
  if (station === 'tram_ban') {
    return arm.flatMap((j) =>
      (j.servos ?? []).map((s) => ({
        name: s.name,
        id: s.motorId,
        kind: j.name.endsWith('_wrist_roll') ? ('full' as const) : ('measure' as const),
      })),
    );
  }
  return [
    ...arm.flatMap((j) =>
      (j.servos ?? []).map((s) => ({
        name: s.name,
        id: s.motorId,
        kind: j.name.endsWith('_wrist_roll') ? ('full' as const) : ('measure' as const),
      })),
    ),
    ...M1_LITE_WHEELS.map((w) => ({ name: w.name, id: w.motorId, kind: 'wheel' as const })),
  ];
}

/** Dựng file calibration như LeRobot: homing, min/max; servo `full` và bánh 0–4095. Ném khi một khớp đo có min ≥ max. */
export function buildM1LiteCalibration(
  servos: readonly M1LiteCalServo[],
  homing: Readonly<Record<string, number>>,
  ranges: Readonly<Record<string, { readonly min: number; readonly max: number }>>,
): LeRobotCalibration {
  const out: Record<string, MotorCalibration> = {};
  for (const s of servos) {
    if (s.kind === 'wheel') {
      out[s.name] = { id: s.id, drive_mode: 0, homing_offset: 0, range_min: 0, range_max: 4095 };
      continue;
    }
    const r = s.kind === 'full' ? { min: 0, max: 4095 } : ranges[s.name];
    if (r === undefined || r.min >= r.max) throw new Error(`${s.name}: range_min >= range_max`);
    out[s.name] = {
      id: s.id,
      drive_mode: 0,
      homing_offset: homing[s.name] ?? 0,
      range_min: r.min,
      range_max: r.max,
    };
  }
  return out;
}

/** Tư thế nghỉ của tay giả (độ; kẹp %). */
export function m1LiteHome(joint: string): number {
  if (joint.endsWith('_gripper')) return 20;
  if (joint.endsWith('_elbow_flex')) return 60;
  if (joint.endsWith('_shoulder_lift')) return -30;
  return 0;
}
