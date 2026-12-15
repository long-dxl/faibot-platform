// SPDX-License-Identifier: Apache-2.0
// Thông số Faibot M1 v0.5 (P-L, tay AM-ARM200 6+1) cho HAL: bus, bảng servo, ghép đôi (chỉ bản P-A lịch sử), quy đổi
// mặc định, giới hạn mô-men, ngưỡng giám sát cặp. Chép từ SDK Python của M1 (sdk/faibotic/spec.py, limits.py,
// backends/feetech.py ở commit b690e93, cùng commit với `joints.gen.ts`); test hal m1-spec so từng số với giá trị
// m1-sync đọc từ spec.py (SOURCE.json `specCheck.values`). Số nào là giả định trong SDK thì ghi lại ở đây. Giới hạn
// mềm và bảng ghép không nằm ở đây mà ở `joints.gen.ts` (xem `limits.ts`).

/**
 * Bus M1 v0.5 (`spec.SERVO_BUS`): BUS_L, BUS_R trên trạm hai tay, BUS_B trên tấm điện đế (3 bánh + lift). Core đặt
 * tên thường: `left` = BUS_L, `right` = BUS_R, `base` = BUS_B. Chế độ bàn thử (`bench`) gộp mọi servo vào một bus
 * `main` như `FeetechBackend` của SDK (một cổng).
 */
export const M1_BUSES = ['left', 'right', 'base'] as const;
export type M1Bus = (typeof M1_BUSES)[number];
/** Tên bus SDK -> tên bus core. */
export const M1_SDK_BUS: Readonly<Record<string, M1Bus>> = {
  BUS_L: 'left',
  BUS_R: 'right',
  BUS_B: 'base',
};
/** Bus duy nhất của chế độ bàn thử (mọi servo trên một cổng). */
export const M1_BENCH_BUS = 'main';
/** Cách nối bus: `split` ba cổng như robot (mặc định), `bench` một cổng gộp. */
export type M1BusMode = 'split' | 'bench';

/** Tên bus của một cách nối. */
export function m1BusNames(mode: M1BusMode = 'split'): readonly string[] {
  return mode === 'bench' ? [M1_BENCH_BUS] : M1_BUSES;
}

/** Hai bên tay. */
export const M1_SIDES = ['left', 'right'] as const;

/** Khớp mỗi tay theo thứ tự SDK (`ARM_JOINTS` + gripper): AM-ARM200 6+1, chuỗi gập -> yaw -> cuộn. */
export const M1_ARM_JOINTS = [
  'pan',
  'shoulder',
  'elbow',
  'wrist_flex',
  'wrist_yaw',
  'wrist_roll',
  'gripper',
] as const;

/** 15 khớp theo thứ tự `spec.all_joint_names()`: tay trái, tay phải, lift. */
export const M1_JOINTS: readonly string[] = [
  ...M1_SIDES.flatMap((s) => M1_ARM_JOINTS.map((j) => `${s}_${j}`)),
  'lift',
];

/** Vai trò của một servo trên bus. */
export type M1ServoRole = 'joint' | 'pair_b' | 'wheel';

/** Một servo trên bus: tên SDK, ID, model, vai trò, khớp nó lái (bánh xe: `null`), bus (`spec.SERVO_BUS`). */
export interface M1Servo {
  readonly name: string;
  readonly id: number;
  readonly model: 'sts3215' | 'sts3095';
  readonly role: M1ServoRole;
  readonly joint: string | null;
  readonly bus: M1Bus;
}

/**
 * `spec.ARM_SERVO` (v0.5, AM-ARM200): pan, vai, khuỷu dùng STS3095; gập, yaw, cuộn, kẹp STS3215. Lift STS3095, bánh
 * xe STS3215 (`limits.servo_model`).
 */
function modelOf(joint: string): M1Servo['model'] {
  return /_(pan|shoulder|elbow)$/.test(joint) || joint === 'lift' ? 'sts3095' : 'sts3215';
}

/** `spec.SERVO_IDS` (P-L 6+1, 18 servo): tên servo SDK -> ID. Yaw cổ tay lấy 21/22 (17–20 là ID servo B lịch sử). */
const SERVO_IDS: readonly (readonly [string, number])[] = [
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

/** `spec.PA_PAIR_IDS`: servo B của bản ghép đôi P-A (lịch sử, v0.3–v0.4.6), chỉ dùng khi bật `paired`. */
const PA_PAIR_IDS: readonly (readonly [string, number])[] = [
  ['left_shoulder_b', 17],
  ['right_shoulder_b', 18],
  ['left_elbow_b', 19],
  ['right_elbow_b', 20],
];

/** Bus của servo theo `spec.SERVO_BUS`; servo B (P-A) nằm cùng bus với tay của nó. */
function busOf(name: string): M1Bus {
  if (name.startsWith('left_')) return 'left';
  if (name.startsWith('right_')) return 'right';
  return 'base';
}

function servoOf(name: string, id: number): M1Servo {
  const bus = busOf(name);
  if (name.startsWith('wheel_'))
    return { name, id, model: 'sts3215', role: 'wheel', joint: null, bus };
  if (name.endsWith('_b')) {
    const joint = name.slice(0, -2);
    return { name, id, model: modelOf(joint), role: 'pair_b', joint, bus };
  }
  return { name, id, model: modelOf(name), role: 'joint', joint: name, bus };
}

/**
 * Bảng 18 servo theo ID của P-L 6+1 (mặc định): mỗi khớp một servo. Bánh xe (13–15) thuộc đế: plugin chỉ tắt torque
 * chúng (dừng khẩn, ngắt), không bật.
 */
export const M1_SERVOS: readonly M1Servo[] = SERVO_IDS.map(([n, id]) => servoOf(n, id)).sort(
  (a, b) => a.id - b.id,
);

/** Bốn servo B của bản ghép đôi P-A (vai, khuỷu mỗi bên), ID 17–20. */
export const M1_PA_PAIR_SERVOS: readonly M1Servo[] = PA_PAIR_IDS.map(([n, id]) => servoOf(n, id));

/** Bảng servo theo cách lắp: P-L 18 servo, hoặc thêm 4 servo B khi `paired` (P-A, `spec.PA_PAIRED_JOINTS`). */
export function m1Servos(paired = false): readonly M1Servo[] {
  return paired ? [...M1_SERVOS, ...M1_PA_PAIR_SERVOS].sort((a, b) => a.id - b.id) : M1_SERVOS;
}

/** Khớp ghép đôi -> tên servo B của bản P-A (`backends/feetech.py` `pairs_for(spec.PA_PAIRED_JOINTS)`). */
export const M1_PA_PAIRS: Readonly<Record<string, string>> = Object.fromEntries(
  M1_PA_PAIR_SERVOS.map((s) => [s.joint!, s.name]),
);

/** Khớp ghép đôi theo cách lắp: P-L không ghép (`spec.PAIRED_JOINTS` rỗng). */
export function m1Pairs(paired = false): Readonly<Record<string, string>> {
  return paired ? M1_PA_PAIRS : {};
}

/** Khớp ghép đôi của bản mặc định P-L: rỗng. */
export const M1_PAIRS: Readonly<Record<string, string>> = m1Pairs(false);

/** Ba bánh xe của đế (`spec.SERVO_IDS`), chạy `MODE_WHEEL`: không phải khớp; plugin chỉ tắt torque, không bao giờ bật. */
export const M1_WHEELS: readonly M1Servo[] = M1_SERVOS.filter((s) => s.role === 'wheel');

/** Servo khớp quay có quy đổi `{zero, sign}` theo cách lắp: 12 servo P-L (pan, vai, khuỷu, gập, yaw, cuộn), + 4 servo B. */
export function m1RevoluteServos(paired = false): readonly string[] {
  return m1Servos(paired)
    .filter((s) => s.role !== 'wheel' && s.name !== 'lift' && !s.name.endsWith('_gripper'))
    .map((s) => s.name);
}
/** Servo khớp quay của bản mặc định P-L (12). */
export const M1_REVOLUTE_SERVOS: readonly string[] = m1RevoluteServos(false);
/** Hai servo kẹp, quy đổi `{closed, open}`. */
export const M1_GRIPPER_SERVOS: readonly string[] = M1_SERVOS.filter((s) =>
  s.name.endsWith('_gripper'),
).map((s) => s.name);

/** Tên loại tay (`ArmPlugin.type`, `DeviceCalibrationDoc.robotType`). */
export const M1_ROBOT_TYPE = 'faibot_m1';
/** Định dạng calibration của M1 (`ArmCapabilities.calibrationFormat`, C3 `DeviceCalibrationDoc.format`). */
export const M1_CALIBRATION_FORMAT = 'faibot-m1-calibration/1';

/** Bước encoder mỗi vòng servo. */
export const STEPS_PER_REV = 4096;

/** `spec.PAIR_MAX_POS_DIFF_DEG` (giả định trong SDK, IPQC chưa có ngưỡng). */
export const PAIR_MAX_POS_DIFF_DEG = 3.0;
/** `spec.PAIR_FAULT_CYCLES`: số lần đọc liên tiếp vượt ngưỡng mới dừng. */
export const PAIR_FAULT_CYCLES = 3;

/**
 * Chênh tải hai servo của một cặp như SDK (`spec.py` PAIR_MAX_LOAD_DIFF, `feetech.py` `_check_pairs`): tải servo B đổi
 * về khung khớp, `|L_a − L_b| / max(0,5·(|L_a| + |L_b|), sàn)` vượt 20 % là cặp xấu ở lần đọc đó. Lệch góc và chênh
 * tải dùng chung một bộ đếm (`_pair_bad`): xấu `PAIR_FAULT_CYCLES` lần liên tiếp thì dừng cặp.
 */
export const PAIR_MAX_LOAD_DIFF_RATIO = 0.2;
/** Sàn của mẫu số (‰ của `Present_Load`, 10 % định mức), để tải nhỏ không chia cho số gần 0. */
export const PAIR_LOAD_FLOOR_PERMILLE = 100;

/** Zero đo được lệch quá ngần này (độ) so với 2048 thì coi như lắp lệch răng hoặc sai tư thế (PLAN 3.15 C.3). */
export const M1_ZERO_MAX_DEV_DEG = 15;
/** Hành trình kẹp ghi được nhỏ nhất (bước) để nhận `{closed, open}` (ước lượng, chưa đo trên phần cứng). */
export const M1_GRIPPER_MIN_SPAN = 100;

/** `spec.LIFT_RANGE` (m): v0.5 thanh răng, hành trình CAD P-L −160..+290 mm (trước v0.5: 0..0,5). */
export const LIFT_RANGE_M = [0.0, 0.45] as const;
/** `spec.LIFT_PINION_PITCH_D` (m): bánh răng 20 răng m1,5, vòng chia Ø30, truyền động trực tiếp (không tự hãm). */
export const LIFT_PINION_PITCH_D = 0.03;
/** `spec.LIFT_STEPS_PER_M` = round(4096 / (π · 0,030)) = 43.460 (v0.4 vitme: 128.000). */
export const LIFT_STEPS_PER_M = Math.round(STEPS_PER_REV / (Math.PI * LIFT_PINION_PITCH_D));
/** `spec.LIFT_RAW_ZERO_M`: raw 0 ở đáy hành trình (homing về công tắc dưới); v0.4 đặt giữa hành trình. */
export const LIFT_RAW_ZERO_M = 0.0;
/** `spec.LIFT_SPEED_MAX` (m/s): giữ số của v0.4 tới khi đo thử rơi (DK-N4), chưa nới. */
export const LIFT_SPEED_MAX = 0.0145;
/** 1 kg·cm theo N·m (`spec.KGCM`). */
const KGCM = 0.0980665;
/**
 * `spec.lift_torque_limit_permille()`: TORQUE_LIMIT lift (‰ mô-men chặn 95 kg·cm) = min(70 % định mức 22,5 kg·cm,
 * 0,5 · F_đo · r) với F_đo = 120 N [giả định trong SDK, chờ đo DK-N18], r = 15 mm. Ra 97 ‰.
 */
export const LIFT_TORQUE_LIMIT_PERMILLE = Math.round(
  (1000 * Math.min((70 / 100) * 22.5 * KGCM, 0.5 * 120 * (LIFT_PINION_PITCH_D / 2))) / (95 * KGCM),
);

/** `spec.TORQUE_LIMIT_PCT` (v0.5, R2 7.4): TORQUE_LIMIT theo nhóm servo, % mô-men chặn [đề xuất trong SDK, chưa đo]. */
export const M1_TORQUE_LIMIT_PCT: Readonly<Record<string, number>> = {
  shoulder: 60,
  elbow: 60,
  pan: 50,
  wrist_yaw: 80,
  wrist_roll: 50,
  gripper: 50,
  wrist_flex: 60,
  wheel: 50,
};
/** `spec.SHOULDER_TORQUE_LIMIT_KGCM`: tổng mô-men các servo của một khớp vai (kg·cm). */
export const SHOULDER_TORQUE_LIMIT_KGCM = 60.0;
/** Mô-men chặn STS3095 (kg·cm, `spec.STS3095.stall_kgcm`). */
const STS3095_STALL_KGCM = 95.0;

/** `limits.servo_group`: nhóm servo theo tên (`left_shoulder_b` -> `shoulder`, `wheel_0` -> `wheel`). */
export function m1ServoGroup(name: string): string {
  if (name === 'lift') return 'lift';
  if (name.startsWith('wheel')) return 'wheel';
  const j = name.slice(name.indexOf('_') + 1);
  return j.endsWith('_b') ? j.slice(0, -2) : j;
}

/**
 * `limits.torque_limits(names)`: TORQUE_LIMIT (‰ mô-men chặn) của từng servo trong `names`. Vai: nhỏ hơn của % nhóm và
 * `SHOULDER_TORQUE_LIMIT_KGCM` chia đều số servo của khớp có trong `names` (P-L: 600 ‰; P-A cặp: 316 ‰ mỗi servo);
 * lift: `LIFT_TORQUE_LIMIT_PERMILLE`.
 */
export function m1TorqueLimits(names: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const n of names) {
    const g = m1ServoGroup(n);
    if (g === 'lift') {
      out[n] = LIFT_TORQUE_LIMIT_PERMILLE;
      continue;
    }
    const pct = M1_TORQUE_LIMIT_PCT[g];
    if (pct === undefined) throw new RangeError(`không có nhóm giới hạn mô-men cho ${n}`);
    let per = 10 * pct;
    if (g === 'shoulder') {
      const joint = n.endsWith('_b') ? n.slice(0, -2) : n;
      const k = names.filter((x) => x === joint || x === `${joint}_b`).length;
      per = Math.min(per, Math.round((1000 * SHOULDER_TORQUE_LIMIT_KGCM) / k / STS3095_STALL_KGCM));
    }
    out[n] = per;
  }
  return out;
}

/** Quy đổi một servo khớp quay: raw = zero + sign · q · 4096 / 2π. */
export interface M1RevoluteCal {
  readonly kind: 'revolute';
  readonly zero: number;
  readonly sign: 1 | -1;
}
/** Kẹp: 0 % tại `closed`, 100 % tại `open`. */
export interface M1GripperCal {
  readonly kind: 'gripper';
  readonly closed: number;
  readonly open: number;
}
/** Lift: raw = zero + (m − offsetM) · countsPerM, số có dấu 15 bit. */
export interface M1LiftCal {
  readonly kind: 'lift';
  readonly zero: number;
  readonly countsPerM: number;
  readonly offsetM: number;
}
/** Quy đổi một servo. */
export type M1ServoCal = M1RevoluteCal | M1GripperCal | M1LiftCal;
/** Quy đổi của mọi servo khớp (kể cả servo B), theo tên servo SDK. */
export type M1Calibration = Readonly<Record<string, M1ServoCal>>;

/**
 * `default_calibration(mirror=True)` của SDK: raw 2048 = 0 rad, servo B (P-A) lắp đối xứng nên `sign = −1`;
 * kẹp 2048 đóng, 2900 mở; lift raw 0 tại đáy (0 m), 43.460 bước/m. Giá trị thật đo khi lắp ráp.
 */
export function defaultM1Calibration(paired = false): M1Calibration {
  const out: Record<string, M1ServoCal> = {};
  for (const s of m1Servos(paired)) {
    if (s.role === 'wheel') continue;
    if (s.name === 'lift') {
      out[s.name] = {
        kind: 'lift',
        zero: 0,
        countsPerM: LIFT_STEPS_PER_M,
        offsetM: LIFT_RAW_ZERO_M,
      };
    } else if (s.name.endsWith('_gripper')) {
      out[s.name] = { kind: 'gripper', closed: 2048, open: 2900 };
    } else {
      out[s.name] = { kind: 'revolute', zero: 2048, sign: s.role === 'pair_b' ? -1 : 1 };
    }
  }
  return out;
}

/** Giá trị SI (rad, m, %) -> bước servo. Khớp quay và kẹp kẹp trong [0, 4095]; lift kẹp trong ±32767. */
export function toRaw(cal: M1ServoCal, v: number): number {
  switch (cal.kind) {
    case 'lift':
      return clampInt(Math.round(cal.zero + (v - cal.offsetM) * cal.countsPerM), -32767, 32767);
    case 'gripper':
      return clampInt(Math.round(cal.closed + ((cal.open - cal.closed) * v) / 100), 0, 4095);
    case 'revolute':
      return clampInt(
        Math.round(cal.zero + (cal.sign * v * STEPS_PER_REV) / (2 * Math.PI)),
        0,
        4095,
      );
  }
}

/** Bước servo -> giá trị SI (rad, m, %). */
export function fromRaw(cal: M1ServoCal, raw: number): number {
  switch (cal.kind) {
    case 'lift':
      return (raw - cal.zero) / cal.countsPerM + cal.offsetM;
    case 'gripper':
      return (100 * (raw - cal.closed)) / (cal.open - cal.closed);
    case 'revolute':
      return (cal.sign * (raw - cal.zero) * 2 * Math.PI) / STEPS_PER_REV;
  }
}

function clampInt(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}
