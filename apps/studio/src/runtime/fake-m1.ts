// SPDX-License-Identifier: Apache-2.0
// Faibot M1 giả cho runtime giả của Studio (PLAN 3.15 mục E): mô tả tay như plugin `faibot_m1` sẽ khai qua
// `describeArm` (v0.5 P-L: 15 khớp, 18 servo trên ba bus, mỗi khớp một servo, yaw cổ tay ID 21/22, lift khoá, 3 bánh
// xe là servo phụ), các bước calibrate theo mục C.3 và cách dựng `DeviceCalibrationDoc`. Không phải trọng tài về số
// học: bảng servo chép lại từ `packages/hal/src/plugins/m1/spec.ts`, giới hạn mềm từ `joints.gen.ts` (bản joints.json đã ghim);
// Platform không nhập `@faibotic/hal`. Bản build thường lấy mô tả từ `describeArm` của plugin thật; test
// `fake-m1-parity.test.ts` (TM.12.parity) giữ file này trùng bản thật.
import type {
  ArmCapabilities,
  CalibrationStep,
  DeviceCalibrationDoc,
  JointSpec,
  ServoRef,
} from '@faibotic/contracts';
import { M1_CALIBRATION_FORMAT } from '../calibration/device-store.ts';

export const M1_TYPE = 'faibot_m1';

/** Khớp một tay theo thứ tự SDK, kèm giới hạn mềm (độ; kẹp %) theo joints.json. */
const ARM: readonly (readonly [string, number, number])[] = [
  ['pan', -70, 70],
  ['shoulder', -80, 48.5],
  ['elbow', -10, 127],
  ['wrist_flex', -77.5, 70],
  ['wrist_yaw', -81, 80],
  ['wrist_roll', -160, 160],
  ['gripper', 0, 100],
];

/** ID servo theo `spec.SERVO_IDS` (v0.5 P-L, mỗi khớp một servo). */
const ID: Readonly<Record<string, number>> = {
  left_pan: 1,
  left_shoulder: 2,
  left_elbow: 3,
  left_wrist_flex: 4,
  left_wrist_yaw: 21,
  left_wrist_roll: 5,
  left_gripper: 6,
  right_pan: 7,
  right_shoulder: 8,
  right_elbow: 9,
  right_wrist_flex: 10,
  right_wrist_yaw: 22,
  right_wrist_roll: 11,
  right_gripper: 12,
  lift: 16,
};

/** `spec.ARM_SERVO`: pan, vai, khuỷu và lift STS3095. */
const modelOf = (joint: string): string =>
  /_(pan|shoulder|elbow)$/.test(joint) || joint === 'lift' ? 'sts3095' : 'sts3215';

function joint(
  side: 'left' | 'right',
  [suffix, min, max]: readonly [string, number, number],
): JointSpec {
  const name = `${side}_${suffix}`;
  const model = modelOf(name);
  return {
    name,
    motorId: ID[name]!,
    model,
    norm: suffix === 'gripper' ? 'range_0_100' : 'degrees',
    bus: side,
    limits: { min, max },
    // Như plugin thật: mọi khớp liệt kê servo của nó (v0.5: một servo mỗi khớp).
    servos: [{ name, motorId: ID[name]!, model, bus: side }],
  };
}

/** 15 khớp theo thứ tự `spec.all_joint_names()`: tay trái, tay phải, lift (khoá, 0–100 = 0–0,45 m). */
export const M1_JOINT_SPECS: readonly JointSpec[] = [
  ...ARM.map((a) => joint('left', a)),
  ...ARM.map((a) => joint('right', a)),
  {
    name: 'lift',
    motorId: ID['lift']!,
    model: 'sts3095',
    norm: 'range_0_100',
    bus: 'base',
    limits: { min: 0, max: 100 },
    locked: true,
    servos: [{ name: 'lift', motorId: ID['lift']!, model: 'sts3095', bus: 'base' }],
  },
];

/** Ba bánh xe (ID 13–15): servo phụ, chỉ tắt torque, không bao giờ bật. */
export const M1_AUX: readonly ServoRef[] = [0, 1, 2].map((i) => ({
  name: `wheel_${i}`,
  motorId: 13 + i,
  model: 'sts3215',
  bus: 'base',
}));

export const M1_CAPABILITIES: ArmCapabilities = {
  torqueControl: true,
  autoCalibrate: false,
  backdrivable: false,
  buses: ['left', 'right', 'base'],
  hotIoTimeoutMs: 12,
  calibrationFormat: M1_CALIBRATION_FORMAT,
};

/** Một servo trên bus của M1 giả. */
export interface M1FakeServo {
  readonly name: string;
  readonly id: number;
  /** Khớp servo lái; bánh xe: `null`. */
  readonly joint: string | null;
  /** Servo B lắp đối xứng. */
  readonly mirrored: boolean;
}

/** Đủ 18 servo theo thứ tự ID. */
export const M1_FAKE_SERVOS: readonly M1FakeServo[] = [
  ...M1_JOINT_SPECS.flatMap((j) =>
    (j.servos ?? [{ name: j.name, motorId: j.motorId, model: j.model }]).map((s) => ({
      name: s.name,
      id: s.motorId,
      joint: j.name,
      mirrored: s.mirrored === true,
    })),
  ),
  ...M1_AUX.map((s) => ({ name: s.name, id: s.motorId, joint: null, mirrored: false })),
].sort((a, b) => a.id - b.id);

/** Tên 15 khớp. */
export const M1_JOINT_NAMES: readonly string[] = M1_JOINT_SPECS.map((j) => j.name);

/** Servo quay được đo zero (không kẹp, không lift, không bánh): 12 servo. */
export const M1_ZERO_SERVOS: readonly string[] = M1_FAKE_SERVOS.filter(
  (s) => s.joint !== null && s.joint !== 'lift' && !s.joint.endsWith('_gripper'),
).map((s) => s.name);

/** Hai kẹp đo hành trình đóng mở. */
export const M1_GRIPPERS: readonly string[] = ['left_gripper', 'right_gripper'];

/**
 * Các bước calibrate của M1 (PLAN 3.15 mục C.3): chuẩn bị (tắt torque cả 18, kiểm đủ 18 servo đúng ID), đo zero ở tư
 * thế chuẩn, đo hành trình hai kẹp. Lift và bánh xe không calibrate.
 */
export const M1_STEPS: readonly CalibrationStep[] = [
  { id: 'prepare', messageKey: 'calibrate.m1.prepare', kind: 'wait_user' },
  { id: 'zero', messageKey: 'calibrate.m1.zero', kind: 'wait_user' },
  { id: 'gripper_range', messageKey: 'calibrate.m1.gripper_range', kind: 'record_range' },
];

/** Lệch zero tối đa so với 2048 (bước) trước khi coi là lắp lệch răng hoặc sai tư thế: 15° (ước lượng, chưa đo trên robot thật). */
export const M1_ZERO_TOLERANCE = Math.round((15 * 4096) / 360);

/** `spec.LIFT_STEPS_PER_M` (v0.5): bánh răng Ø30 trên thanh răng, 43.460 bước/m. */
const LIFT_COUNTS_PER_M = Math.round(4096 / (Math.PI * 0.03));
/** `spec.LIFT_RAW_ZERO_M` (v0.5): raw 0 ở đáy, giữ nguyên trong file (lift không calibrate). */
const LIFT_OFFSET_M = 0;

/**
 * Dựng calibration M1 từ số đo: servo quay `{zero, sign}` (servo B `sign = −1`), kẹp `{closed, open}`, lift giữ số mặc
 * định của SDK. Thiếu số đo: ném lỗi (nơi gọi đổi thành `hal.calibration_invalid`).
 */
export function buildM1Doc(
  zeros: Readonly<Record<string, number>>,
  grippers: Readonly<Record<string, { readonly closed: number; readonly open: number }>>,
): DeviceCalibrationDoc {
  const servos: Record<string, Record<string, number>> = {};
  for (const s of M1_FAKE_SERVOS) {
    if (s.joint === null) continue;
    if (s.joint === 'lift') {
      servos[s.name] = { zero: 0, countsPerM: LIFT_COUNTS_PER_M, offsetM: LIFT_OFFSET_M };
    } else if (s.joint.endsWith('_gripper')) {
      const g = grippers[s.name];
      if (g === undefined || g.closed === g.open) throw new Error(`${s.name}: chưa đo hành trình`);
      servos[s.name] = { closed: g.closed, open: g.open };
    } else {
      const z = zeros[s.name];
      if (z === undefined) throw new Error(`${s.name}: chưa đo zero`);
      servos[s.name] = { zero: z, sign: s.mirrored ? -1 : 1 };
    }
  }
  return { format: M1_CALIBRATION_FORMAT, robotType: M1_TYPE, servos };
}

/** Servo phải có trong file M1 (mọi servo khớp, kể cả lift với số mặc định). */
export const M1_DOC_SERVOS: readonly string[] = M1_FAKE_SERVOS.filter((s) => s.joint !== null).map(
  (s) => s.name,
);

/** Kiểm một file M1: lỗi đầu tiên tìm thấy, `null` khi hợp lệ. */
export function m1DocProblem(doc: DeviceCalibrationDoc): string | null {
  if (doc.format !== M1_CALIBRATION_FORMAT) return 'format';
  if (doc.robotType !== M1_TYPE) return 'robotType';
  for (const name of M1_DOC_SERVOS) {
    const s = doc.servos[name];
    if (s === undefined) return `thiếu ${name}`;
    for (const v of Object.values(s)) if (!Number.isFinite(v)) return `${name} không hữu hạn`;
  }
  return null;
}

/** Vị trí khớp (đơn vị thiết bị) ở tư thế `home` của joints.json; lift 0 (đọc được, chưa hiệu chuẩn). */
export const M1_HOME: Readonly<Record<string, number>> = {
  left_pan: 0,
  left_shoulder: -80,
  left_elbow: 102,
  left_wrist_flex: 68,
  left_wrist_yaw: 0,
  left_wrist_roll: 0,
  left_gripper: 100,
  right_pan: 0,
  right_shoulder: -80,
  right_elbow: 102,
  right_wrist_flex: 68,
  right_wrist_yaw: 0,
  right_wrist_roll: 0,
  right_gripper: 100,
  lift: 0,
};
