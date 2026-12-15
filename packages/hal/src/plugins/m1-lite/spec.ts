// SPDX-License-Identifier: Apache-2.0
// Hằng của plugin `faibot_m1_lite` ngoài file cấu hình servo: tên loại, cờ phần cứng thật, giới hạn mềm của tay (từ
// `joints.gen.ts`, sinh bởi tooling/m1lite-sync.mjs), tham số lift và bánh mà robot chưa cấp. Số nào chưa có nguồn đều
// ghi "tạm".
import type { LiftCapabilities } from '@faibotic/contracts';
import {
  M1_LITE_COUPLINGS,
  M1_LITE_JOINTS_SOURCE,
  M1_LITE_SDK_JOINTS,
  M1_LITE_SDK_POSES,
} from './joints.gen.ts';
import { M1_LITE_ARM_JOINT_NAMES, M1_LITE_SERVO_MODELS, M1_LITE_SIDES } from './layout.ts';

/** Khoá lift trong `joints.gen.ts` và feature dataset. */
const LIFT_KEY = 'lift_axis.height_mm';

export { M1_LITE_JOINTS_SOURCE };

/** Tên loại tay (`ArmPlugin.type`, `robot_type` của dataset). */
export const M1_LITE_ROBOT_TYPE = 'faibot_m1_lite';

/**
 * Cổng phần cứng thật của plugin bản gọn (docs/M1-LITE-lerobot.md mục 1.1 điều 3), độc lập với
 * `M1_LIMITS_HARDWARE_READY` của plugin cũ. `false`: `connect` qua transport không phải `fake` ném trước mọi gói;
 * bus ảo vẫn chạy. Bật cờ là một PR R3 riêng có số đo trên bộ thật (R-1, R-2, R-5, E-stop phần cứng, `hold`, giới
 * hạn mềm v0.5).
 */
export const M1_LITE_HARDWARE_READY: boolean = false;

type ArmJointName = (typeof M1_LITE_ARM_JOINT_NAMES)[number];
type Range = { readonly min: number; readonly max: number };

/**
 * Quy đổi góc SDK của robot (độ, `joints.gen.ts`) sang độ LeRobot của plugin (`use_degrees`, 0 = tư thế lúc
 * calibrate): `lerobot = sign · (sdk − zeroSdkDeg)`. **TẠM (câu R-8, chưa xác minh):** giả định tư thế calibrate của
 * AM-ARM200 là tư thế 0 của SDK (`straight`: tay duỗi ngang ra trước) và chiều servo trùng chiều SDK, hai tay như
 * nhau (hai tay AM-ARM200 lắp giống nhau). Robot trả lời R-8 thì sửa đúng bảng này; giới hạn, tư thế và kẹp ghép tự
 * theo. Kẹp không quy đổi (% theo biên calibration, 0..100 như SDK).
 */
export const M1_LITE_SDK_TO_LEROBOT: Readonly<
  Record<Exclude<ArmJointName, 'gripper'>, { readonly sign: 1 | -1; readonly zeroSdkDeg: number }>
> = Object.freeze({
  shoulder_pan: Object.freeze({ sign: 1, zeroSdkDeg: 0 }),
  shoulder_lift: Object.freeze({ sign: 1, zeroSdkDeg: 0 }),
  elbow_flex: Object.freeze({ sign: 1, zeroSdkDeg: 0 }),
  wrist_flex: Object.freeze({ sign: 1, zeroSdkDeg: 0 }),
  wrist_roll: Object.freeze({ sign: 1, zeroSdkDeg: 0 }),
});

/**
 * Nửa khoảng biểu diễn được quanh tâm calibration theo độ LeRobot (4096 bước, tâm 2047,5): giới hạn mềm không được
 * rộng hơn. Lúc chạy, `armBounds` còn giao với biên calibration thật của từng servo.
 */
export const M1_LITE_SERVO_SPAN_DEG = (180 * 4095) / 4096;

const shortOf = (joint: string): ArmJointName => {
  const short = joint.replace(/^arm_(left|right)_/, '');
  if (short === joint || !(M1_LITE_ARM_JOINT_NAMES as readonly string[]).includes(short))
    throw new RangeError(`không có khớp tay ${joint}`);
  return short as ArmJointName;
};

/** Độ SDK -> độ LeRobot của một khớp tay đầy đủ tên (kẹp: giữ nguyên %). */
export function m1LiteSdkToLeRobot(joint: string, sdk: number): number {
  const short = shortOf(joint);
  if (short === 'gripper') return sdk;
  const m = M1_LITE_SDK_TO_LEROBOT[short];
  return m.sign * (sdk - m.zeroSdkDeg);
}

/** Độ LeRobot -> độ SDK (nghịch đảo của `m1LiteSdkToLeRobot`). */
export function m1LiteLeRobotToSdk(joint: string, deg: number): number {
  const short = shortOf(joint);
  if (short === 'gripper') return deg;
  const m = M1_LITE_SDK_TO_LEROBOT[short];
  return m.sign * deg + m.zeroSdkDeg;
}

function deriveArmLimits(): Readonly<Record<string, Range>> {
  const out: Record<string, Range> = {};
  for (const side of M1_LITE_SIDES)
    for (const short of M1_LITE_ARM_JOINT_NAMES) {
      const joint = `arm_${side}_${short}`;
      const g = M1_LITE_SDK_JOINTS[joint];
      if (!g) throw new Error(`joints.gen.ts thiếu ${joint}`);
      const a = m1LiteSdkToLeRobot(joint, g.limitSoft[0]);
      const b = m1LiteSdkToLeRobot(joint, g.limitSoft[1]);
      const r = { min: Math.min(a, b), max: Math.max(a, b) };
      if (
        short === 'gripper'
          ? r.min < 0 || r.max > 100
          : Math.max(-r.min, r.max) > M1_LITE_SERVO_SPAN_DEG
      )
        throw new Error(`giới hạn mềm ${joint} rộng hơn khoảng servo biểu diễn được`);
      out[joint] = Object.freeze(r);
    }
  return Object.freeze(out);
}

/**
 * Giới hạn mềm của 12 khớp tay theo độ LeRobot (kẹp: %), suy từ `joints.gen.ts` (P-L, ghim commit robot ở
 * `M1_LITE_JOINTS_SOURCE`) qua `M1_LITE_SDK_TO_LEROBOT`. Đây là chỗ duy nhất plugin đọc giới hạn khớp tay. Số còn
 * **tạm** ở hai chỗ: robot vẫn dùng giới hạn của P-A cho P-L (DK-N38) và quy đổi tư thế calibrate chưa xác minh
 * (R-8); vì vậy `M1_LITE_LIMITS_PROVISIONAL` giữ `true` và cờ phần cứng giữ tắt.
 */
export const M1_LITE_ARM_LIMITS: Readonly<Record<string, Range>> = deriveArmLimits();

/**
 * Bảng theo tên khớp ngắn (hai tay như nhau). Giữ tên cũ để nơi dùng không đổi; số nay là `M1_LITE_ARM_LIMITS` của
 * tay trái, đã kiểm trùng tay phải lúc nạp module.
 * @deprecated dùng `M1_LITE_ARM_LIMITS` hoặc `m1LiteSoftLimits`.
 */
export const M1_LITE_PROVISIONAL_LIMITS: Readonly<Record<ArmJointName, Range>> = Object.freeze(
  Object.fromEntries(
    M1_LITE_ARM_JOINT_NAMES.map((short) => {
      const l = M1_LITE_ARM_LIMITS[`arm_left_${short}`]!;
      const r = M1_LITE_ARM_LIMITS[`arm_right_${short}`]!;
      if (l.min !== r.min || l.max !== r.max)
        throw new Error(`giới hạn ${short} hai tay khác nhau: cần bảng theo tên đầy đủ`);
      return [short, l];
    }),
  ) as Record<ArmJointName, Range>,
);

/** `true` khi giới hạn mềm còn tạm (DK-N38 của robot, R-8): cờ phần cứng không được bật. */
export const M1_LITE_LIMITS_PROVISIONAL = true;

/** Giới hạn mềm của một khớp tay đầy đủ tên (`arm_left_elbow_flex`), độ LeRobot (kẹp: %). */
export function m1LiteSoftLimits(joint: string): Range {
  const l = M1_LITE_ARM_LIMITS[joint];
  if (!l) throw new RangeError(`không có khớp tay ${joint}`);
  return l;
}

/** Hành trình lift theo mm (`lift_axis.height_mm`) từ `joints.gen.ts`. Cấu hình mặc định vẫn khoá lift (R-1). */
export const M1_LITE_LIFT_TRAVEL_MM: Range = Object.freeze({
  min: M1_LITE_SDK_JOINTS[LIFT_KEY]!.limitSoft[0],
  max: M1_LITE_SDK_JOINTS[LIFT_KEY]!.limitSoft[1],
});

/** Tư thế đặt tên của robot (`home`, `ready`, …) theo khoá feature không đuôi `.pos`: tay độ LeRobot, kẹp %, lift mm. */
export const M1_LITE_POSES: Readonly<Record<string, Readonly<Record<string, number>>>> =
  Object.freeze(
    Object.fromEntries(
      Object.entries(M1_LITE_SDK_POSES).map(([name, q]) => [
        name,
        Object.freeze(
          Object.fromEntries(
            Object.entries(q).map(([k, v]) => [k, k === LIFT_KEY ? v : m1LiteSdkToLeRobot(k, v)]),
          ),
        ),
      ]),
    ),
  );

const { elbowMax: ELBOW, wristMax: WRIST } = M1_LITE_COUPLINGS;
/** Dung sai nút bảng (độ), như `limits.mjs` của robot. */
const NODE_EPS_DEG = 1e-6;

/** Trần khuỷu (độ SDK) theo vai (độ SDK): nội suy tuyến tính, kẹp hai đầu (`spec.elbow_max`). */
export function m1LiteElbowMaxSdkDeg(shoulder: number): number {
  const xs = ELBOW.shoulderDeg;
  const ys = ELBOW.maxDeg;
  let v: number;
  if (shoulder <= xs[0]) v = ys[0];
  else if (shoulder >= xs[xs.length - 1]!) v = ys[ys.length - 1]!;
  else {
    let i = 0;
    for (let k = 0; k < xs.length - 1; k++) if (xs[k]! <= shoulder) i = k;
    v = ys[i]! + ((ys[i + 1]! - ys[i]!) * (shoulder - xs[i]!)) / (xs[i + 1]! - xs[i]!);
  }
  return Math.min(v, M1_LITE_SDK_JOINTS['arm_left_elbow_flex']!.limitSoft[1]);
}

function bracket(nodes: readonly number[], x0: number): readonly [number, number] {
  const x = nodes.reduce((a, n) => (Math.abs(a - n) < NODE_EPS_DEG ? n : a), x0);
  const n = nodes.length;
  if (x <= nodes[0]!) return [0, 0];
  if (x >= nodes[n - 1]!) return [n - 1, n - 1];
  for (let i = 0; i < n - 1; i++) if (nodes[i]! <= x && x <= nodes[i + 1]!) return [i, i + 1];
  return [n - 1, n - 1];
}

/** Trần gập cổ tay (độ SDK) theo vai và khuỷu (độ SDK): nhỏ nhất bốn nút quanh tư thế (`spec.wrist_max`). */
export function m1LiteWristMaxSdkDeg(shoulder: number, elbow: number): number {
  const [i0, i1] = bracket(WRIST.shoulderDeg, shoulder);
  const [j0, j1] = bracket(WRIST.elbowDeg, elbow);
  const M = WRIST.maxDeg;
  const m = Math.min(M[i0]![j0]!, M[i0]![j1]!, M[i1]![j0]!, M[i1]![j1]!);
  return Math.min(m, M1_LITE_SDK_JOINTS['arm_left_wrist_flex']!.limitSoft[1]);
}

/**
 * Kẹp đích một tay theo độ LeRobot (khoá `arm_<bên>_<khớp>`, kẹp %): từng khớp vào `M1_LITE_ARM_LIMITS`, rồi giới
 * hạn ghép trong hệ SDK (khuỷu theo vai, cổ tay theo vai và khuỷu), như `clampArm` của `limits.mjs` robot. Khớp thiếu
 * trong `target` lấy ở `current`; trả về đủ khớp có trong một trong hai. Mọi lệnh tay của lớp thiết bị (cả
 * `tram_ban` và `di_dong`) đi qua hàm này trong `sendAction` (`clampArmTargets` của device.ts).
 */
export function m1LiteClampArm(
  side: (typeof M1_LITE_SIDES)[number],
  target: Readonly<Record<string, number>>,
  current: Readonly<Record<string, number>> = {},
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const short of M1_LITE_ARM_JOINT_NAMES) {
    const k = `arm_${side}_${short}`;
    const v = target[k] ?? current[k];
    if (v === undefined) continue;
    const l = m1LiteSoftLimits(k);
    out[k] = Math.min(Math.max(v, l.min), l.max);
  }
  const ks = `arm_${side}_shoulder_lift`;
  const ke = `arm_${side}_elbow_flex`;
  const kw = `arm_${side}_wrist_flex`;
  if (out[ks] === undefined || out[ke] === undefined) return out;
  const s = m1LiteLeRobotToSdk(ks, out[ks]);
  let e = m1LiteLeRobotToSdk(ke, out[ke]);
  const emax = m1LiteElbowMaxSdkDeg(s);
  if (e > emax) {
    e = emax;
    out[ke] = m1LiteSdkToLeRobot(ke, e);
  }
  if (out[kw] !== undefined) {
    const wmax = m1LiteWristMaxSdkDeg(s, e);
    if (m1LiteLeRobotToSdk(kw, out[kw]) > wmax) out[kw] = m1LiteSdkToLeRobot(kw, wmax);
  }
  return out;
}

/** Hạn mỗi lần đọc/ghi của vòng nóng (ms), tạm như SO-101; đo lại trên bus thật. */
export const M1_LITE_HOT_IO_TIMEOUT_MS = 12;

/** Cứ chừng này lần `readState` thì đọc thêm `Torque_Enable` của servo đang giữ lực để bắt servo mất nguồn rồi có lại. */
export const M1_LITE_TORQUE_CHECK_EVERY = 15;

/** `Torque_Limit` (‰) ghi cho bánh lúc `configure` khi đế mở; tạm (robot chưa cấp, câu R-2). */
export const M1_LITE_WHEEL_TORQUE_LIMIT = 500;

/**
 * Phát hiện bánh kẹt trong vòng nóng (đế mở), cùng kiểu với phát hiện kẹt của lift lúc về gốc: bánh có lệnh
 * `|Goal_Velocity| ≥ M1_LITE_WHEEL_STALL_MIN_CMD` mà `|Present_Velocity| ≤ M1_LITE_WHEEL_STALL_STILL` liên tục
 * `M1_LITE_WHEEL_STALL_MS` thì chốt `bus.stall`; bit OVERLOAD của bánh thì chốt ngay. Cả ba số **tạm** (bước/s, ms),
 * chưa đo trên servo bánh thật (câu R-2, R-5).
 */
export const M1_LITE_WHEEL_STALL_MS = 500;
export const M1_LITE_WHEEL_STALL_MIN_CMD = 100;
export const M1_LITE_WHEEL_STALL_STILL = 20;

/**
 * Lift kẹt hay chạm cữ giữa phiên (đã về gốc). Một khoảng giữa hai lần đọc là "không đi" khi lift có lệnh
 * `|v| ≥ M1_LITE_LIFT_STALL_MIN_MMS` mà vận tốc đọc được gần như 0 (độ lớn dưới `M1_LITE_LIFT_STALL_STILL_MMS`) và
 * theo chiều lệnh chưa tới `M1_LITE_LIFT_STALL_RATIO · |v|`; lift đang chạy ngược lệnh (hãm để đảo chiều) không tính. Không đi liên tục `M1_LITE_LIFT_STALL_MS` thì chốt `bus.stall`
 * (`detail.reason = 'lift_stall'`). Chỉ xét sau khi lệnh đã giữ cùng chiều `M1_LITE_LIFT_STALL_GRACE_MS` (khởi động có
 * gia tốc, đảo chiều không bị bắt oan). Bit OVERLOAD của lift thì chốt ngay (`lift_overload`); servo thật chỉ bật bit
 * này sau `Protection_Time` (cỡ 1 s) nên không đủ cho hạn phát hiện 200 ms.
 * MỌI SỐ Ở ĐÂY LÀ SỐ TẠM, chưa đo trên lift thật; phải đo lại khi có robot (gia tốc, tốc độ chậm nhất lift còn chạy
 * được, câu R-1).
 */
export const M1_LITE_LIFT_STALL_MS = 100;
export const M1_LITE_LIFT_STALL_MIN_MMS = 2;
export const M1_LITE_LIFT_STALL_RATIO = 0.25;
export const M1_LITE_LIFT_STALL_STILL_MMS = 1;
export const M1_LITE_LIFT_STALL_GRACE_MS = 100;

/** Bước mỗi vòng của mọi model trong bảng plugin. */
export const M1_LITE_STEPS_PER_REV = 4096;

/** Độ phân giải theo model cho quy đổi LeRobot (gồm `sts3095` chỉ có trong bảng plugin). */
export const M1_LITE_RESOLUTION: Readonly<Record<string, number>> = Object.freeze(
  Object.fromEntries(Object.entries(M1_LITE_SERVO_MODELS).map(([k, v]) => [k, v.resolution])),
);

/** `Model_Number` theo model cho chẩn đoán. */
export const M1_LITE_MODEL_NUMBERS: Readonly<Record<string, number>> = Object.freeze(
  Object.fromEntries(Object.entries(M1_LITE_SERVO_MODELS).map(([k, v]) => [k, v.modelNumber])),
);

/**
 * Lift của plugin (servo chạy chế độ vận tốc, host đếm nhiều vòng từ `Present_Position`, đổi ra mm theo bước ren;
 * vòng P trên host như `lift_axis.py` của lerobot_alohamini, về gốc bằng công tắc thay vì chặn cứng). Chưa có số
 * của robot (câu R-1) nên plugin mặc định không khai `lift` (lift khoá); tuỳ chọn này chỉ dùng cho cấu hình test
 * và sau này cho số robot cấp.
 */
export interface M1LiteLiftOptions {
  /** Khai báo đưa vào `capabilities.lift`. */
  readonly caps: LiftCapabilities;
  /** mm mỗi vòng servo. */
  readonly leadMmPerRev: number;
  /** `1`: `Present_Position` tăng khi lift lên; `-1`: ngược lại. */
  readonly direction: 1 | -1;
  /** Trần tốc độ vòng P (mm/s). */
  readonly maxSpeedMmS: number;
  /** Hệ số P (1/s): vận tốc = kp · (đích − độ cao). */
  readonly kpPerS: number;
  /** Tốc độ về gốc (mm/s). */
  readonly homingSpeedMmS: number;
  /** Độ cao tại công tắc dưới (mm). */
  readonly switchHeightMm: number;
  /** `Torque_Limit` (‰) ghi cho lift lúc về gốc. */
  readonly torqueLimit: number;
  /** Số gói đọc lift lỡ liên tiếp còn chấp nhận (mặc định 2); quá thì lift fault, về "chưa về gốc". */
  readonly maxMissedReads?: number;
  /** Đọc công tắc dưới: `true` khi đang bị ấn. Robot chưa chốt nối vào đâu (R-1): plugin nhận qua hàm. */
  readonly homeSwitch: () => Promise<boolean>;
  /** Chu kỳ đọc lúc về gốc (ms), mặc định 20. */
  readonly pollMs?: number;
  /** Đang ra lệnh chạy mà bộ đếm không đổi quá `stallSteps` trong chừng này ms thì coi là kẹt (mặc định 500). */
  readonly stallMs?: number;
  /** Ngưỡng bước của phát hiện kẹt (mặc định 20). */
  readonly stallSteps?: number;
  /**
   * Cơ cấu lift tự hãm (vitme tự hãm, phanh hay khoá cơ khí: câu R-1). `true`: lift kẹt giữa phiên thì tắt torque lift
   * (servo khỏi gắng sức vào chỗ kẹt). Vắng hay `false`: Goal_Velocity 0 và GIỮ torque, vì tắt torque có thể làm lift
   * rơi.
   */
  readonly selfLocking?: boolean;
}
