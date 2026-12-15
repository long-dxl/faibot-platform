// SPDX-License-Identifier: Apache-2.0
// Bảng servo của Faibot M1 v0.5 (P-L, tay AM-ARM200 6+1) cho bus ảo, khai lại theo `spec.SERVO_IDS` và
// `spec.SERVO_BUS` của SDK Python M1 (commit b690e93; sim không nhập @faibotic/hal; test đối chiếu bảng này với bảng
// của plugin nằm ở runtime). 18 servo, mỗi khớp một servo, trên ba bus: `left` = BUS_L, `right` = BUS_R, `base` =
// BUS_B (ba bánh xe và lift). Bản ghép đôi P-A (lịch sử) thêm bốn servo B ID 17–20. Quy đổi theo
// `default_calibration(mirror=True)` của SDK: khớp quay raw = zero + sign · q · 4096 / 2π (servo B lắp đối xứng,
// sign = −1); kẹp 2048 đóng, 2900 mở; lift số có dấu 15 bit, raw 0 ở đáy (0 m), 43.460 bước/m (bánh răng Ø30 trên
// thanh răng). Số của SDK đều là [chưa kiểm trên phần cứng].

/** Vai trò của một servo trên bus M1. */
export type M1SimServoRole = 'joint' | 'pair_b' | 'wheel';

/** Bus của M1 (`spec.SERVO_BUS`): `left` = BUS_L, `right` = BUS_R, `base` = BUS_B. */
export const M1_SIM_BUSES = ['left', 'right', 'base'] as const;
export type M1SimBus = (typeof M1_SIM_BUSES)[number];

/** Một servo M1 trên bus ảo. */
export interface M1SimServo {
  /** Tên servo SDK, ví dụ `left_wrist_yaw`, `wheel_0`. */
  readonly name: string;
  readonly id: number;
  readonly model: 'sts3215' | 'sts3095';
  readonly role: M1SimServoRole;
  /** Khớp servo lái (theo tên `tree.gen.ts`); bánh xe: `null`. */
  readonly joint: string | null;
  /** Bus chứa servo (servo B nằm cùng bus với tay của nó). */
  readonly bus: M1SimBus;
}

const IDS: readonly (readonly [string, number])[] = [
  ['left_pan', 1],
  ['left_shoulder', 2],
  ['left_elbow', 3],
  ['left_wrist_flex', 4],
  ['left_wrist_roll', 5],
  ['left_gripper', 6],
  ['right_pan', 7],
  ['right_shoulder', 8],
  ['right_elbow', 9],
  ['right_wrist_flex', 10],
  ['right_wrist_roll', 11],
  ['right_gripper', 12],
  ['wheel_0', 13],
  ['wheel_1', 14],
  ['wheel_2', 15],
  ['lift', 16],
  ['left_wrist_yaw', 21],
  ['right_wrist_yaw', 22],
];

const PA_PAIR_IDS: readonly (readonly [string, number])[] = [
  ['left_shoulder_b', 17],
  ['right_shoulder_b', 18],
  ['left_elbow_b', 19],
  ['right_elbow_b', 20],
];

/** `spec.ARM_SERVO`: pan, vai, khuỷu và lift STS3095; còn lại STS3215. */
const isSts3095 = (joint: string) => /_(pan|shoulder|elbow)$/.test(joint) || joint === 'lift';

const busOf = (name: string): M1SimBus =>
  name.startsWith('left_') ? 'left' : name.startsWith('right_') ? 'right' : 'base';

const servoOf = ([name, id]: readonly [string, number]): M1SimServo => {
  const bus = busOf(name);
  if (name.startsWith('wheel_'))
    return { name, id, model: 'sts3215', role: 'wheel', joint: null, bus };
  const joint = name.endsWith('_b') ? name.slice(0, -2) : name;
  return {
    name,
    id,
    model: isSts3095(joint) ? 'sts3095' : 'sts3215',
    role: name.endsWith('_b') ? 'pair_b' : 'joint',
    joint,
    bus,
  };
};

/** 18 servo của P-L theo ID (SDK `spec.SERVO_IDS`). */
export const M1_SIM_SERVOS: readonly M1SimServo[] = IDS.map(servoOf).sort((a, b) => a.id - b.id);

/** Bốn servo B của bản ghép đôi P-A (ID 17–20, `spec.PA_PAIR_IDS`). */
export const M1_SIM_PA_PAIR_SERVOS: readonly M1SimServo[] = PA_PAIR_IDS.map(servoOf);

/** Bảng servo theo cách lắp: P-L 18 servo, P-A (`paired`) 22 servo. */
export function m1SimServos(paired = false): readonly M1SimServo[] {
  return paired
    ? [...M1_SIM_SERVOS, ...M1_SIM_PA_PAIR_SERVOS].sort((a, b) => a.id - b.id)
    : M1_SIM_SERVOS;
}

/** Khớp ghép đôi -> tên servo B của bản P-A. */
export const M1_SIM_PA_PAIRS: Readonly<Record<string, string>> = Object.fromEntries(
  M1_SIM_PA_PAIR_SERVOS.map((s) => [s.joint!, s.name]),
);

/** Khớp ghép đôi theo cách lắp (P-L: rỗng). */
export function m1SimPairs(paired = false): Readonly<Record<string, string>> {
  return paired ? M1_SIM_PA_PAIRS : {};
}

/** Khớp ghép đôi của bản mặc định P-L: rỗng. */
export const M1_SIM_PAIRS: Readonly<Record<string, string>> = m1SimPairs(false);

/** Tên ba bánh xe (ID 13–15). */
export const M1_SIM_WHEELS: readonly string[] = M1_SIM_SERVOS.filter((s) => s.role === 'wheel').map(
  (s) => s.name,
);

/** Mã model STS3215 (bảng của LeRobot 0.6.1). */
export const STS3215_MODEL_NUMBER = 777;
/**
 * CẢNH BÁO: chỉ dùng trên bus ảo. Không đưa số này vào HAL, bảng model hay phép kiểm servo thật.
 *
 * Mã model servo ảo dùng cho STS3095. **Không phải số thật**: STS3095 không có trong bảng LeRobot 0.6.1 và chưa
 * đọc trên servo thật [chưa kiểm]. Chọn số khác 777 để HAL phân biệt được hai loại trên bus ảo.
 */
export const STS3095_MODEL_NUMBER_SIM = 3095;

/** Bước encoder mỗi vòng. */
export const M1_STEPS_PER_REV = 4096;
/** Bước mỗi radian. */
export const M1_STEPS_PER_RAD = M1_STEPS_PER_REV / (2 * Math.PI);
/** Kẹp: raw đóng (0 %) và mở (100 %) theo `default_calibration` của SDK. */
export const M1_GRIPPER_RAW = { closed: 2048, open: 2900 } as const;
/** `spec.LIFT_STEPS_PER_M` = round(4096 / (π · 0,030)): bánh răng Ø30 trên thanh răng, truyền động trực tiếp. */
export const M1_LIFT_STEPS_PER_M = Math.round(M1_STEPS_PER_REV / (Math.PI * 0.03));
/** `spec.LIFT_RAW_ZERO_M`: raw 0 ở đáy hành trình (homing về công tắc dưới). */
export const M1_LIFT_RAW_ZERO_M = 0.0;
/** `spec.LIFT_RANGE` (m): hành trình lift v0.5. */
export const M1_LIFT_RANGE_M = [0.0, 0.45] as const;
/** `spec.LIFT_SPEED_MAX` (m/s), tự tính trong SDK, chưa đo. */
export const M1_LIFT_SPEED_MAX = 0.0145;

/** Servo theo tên; không có thì ném `RangeError`. */
export function m1SimServo(name: string): M1SimServo {
  const s = m1SimServos(true).find((x) => x.name === name);
  if (!s) throw new RangeError(`không có servo ${name}`);
  return s;
}

/**
 * Giá trị khớp (rad, %, m) -> vị trí cơ học (bước, số thực) của một servo khi lắp đúng `zero`.
 * Lift: bước có dấu; kẹp: theo `M1_GRIPPER_RAW`; servo B: ngược chiều quanh `zero` của nó.
 */
export function m1JointToSteps(servo: M1SimServo, value: number, zero = 2048): number {
  if (servo.joint === 'lift') return (value - M1_LIFT_RAW_ZERO_M) * M1_LIFT_STEPS_PER_M;
  if (servo.joint?.endsWith('_gripper')) {
    const { closed, open } = M1_GRIPPER_RAW;
    return closed + ((open - closed) * value) / 100;
  }
  const sign = servo.role === 'pair_b' ? -1 : 1;
  return zero + sign * value * M1_STEPS_PER_RAD;
}

/** Ngược của `m1JointToSteps`. */
export function m1StepsToJoint(servo: M1SimServo, steps: number, zero = 2048): number {
  if (servo.joint === 'lift') return steps / M1_LIFT_STEPS_PER_M + M1_LIFT_RAW_ZERO_M;
  if (servo.joint?.endsWith('_gripper')) {
    const { closed, open } = M1_GRIPPER_RAW;
    return (100 * (steps - closed)) / (open - closed);
  }
  const sign = servo.role === 'pair_b' ? -1 : 1;
  return (sign * (steps - zero)) / M1_STEPS_PER_RAD;
}
