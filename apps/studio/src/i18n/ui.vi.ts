// SPDX-License-Identifier: Apache-2.0
// Chữ tiếng Việt cho các khoá do runtime gửi lên (bước calibrate) và nhãn dùng chung giữa các màn.
import type { ArmRole } from '@faibotic/contracts';
import { DEVICE_SIM_FAULTS, type M1LiteSimFault, type StudioSimFault } from '../runtime/session.ts';

export const ROLE_LABEL: Readonly<Record<ArmRole, string>> = {
  leader: 'Tay leader',
  follower: 'Tay follower',
};

/**
 * Dừng khẩn chưa trọn mà tay chưa xác nhận tắt đã bị ngắt kết nối (`detail.disconnected` của
 * `runtime.estop_incomplete`): servo có thể vẫn giữ lực, runtime chỉ gỡ cờ khi đường khẩn của tay đó xác nhận tắt.
 */
export function disconnectedArmsText(roles: readonly ArmRole[]): string {
  const names = roles.map((r, i) => (i === 0 ? ROLE_LABEL[r] : ROLE_LABEL[r].toLowerCase()));
  const who = names.join(' và ');
  const that = roles.length > 1 ? 'các tay đó' : 'tay đó';
  return `${who} đã ngắt kết nối khi chưa xác nhận tắt lực giữ, servo có thể vẫn đang giữ lực. Rút nguồn điện của ${that}, hoặc cắm lại ${that} rồi bấm Đặt lại để xác nhận tắt.`;
}

/** Tên mặc định của tay, dùng làm `id` của file calibration như `--robot.id` của LeRobot. */
export const ROLE_ID: Readonly<Record<ArmRole, string>> = {
  leader: 'leader_a',
  follower: 'follower_a',
};

/** Tên của leader thứ hai (gói hai leader của bản gọn), cùng thư mục `teleoperators/so101_leader` với leader thứ nhất. */
export const SECOND_LEADER_ID = 'leader_b';

/** Hướng dẫn một bước calibrate, tra theo `messageKey` của C4. */
export interface StepText {
  readonly title: string;
  readonly body: string;
  /** Nhãn nút chạy bước. */
  readonly action: string;
}

export const STEP_TEXTS: Readonly<Record<string, StepText>> = {
  'calibrate.so101.prepare': {
    title: 'Đỡ tay máy, tắt lực giữ',
    body: 'Platform sẽ tắt torque và lưu lại calibration đang có trên servo để huỷ được giữa chừng. Các khớp sẽ thả lỏng: đỡ tay máy trước khi bấm.',
    action: 'Đã đỡ tay, bắt đầu',
  },
  'calibrate.so101.center': {
    title: 'Đặt tay ở giữa hành trình',
    body: 'Torque đã tắt. Đưa mọi khớp về khoảng giữa hành trình của nó (như ảnh tư thế giữa trong hướng dẫn LeRobot), giữ yên rồi bấm nút.',
    action: 'Đã đặt giữa, ghi vị trí',
  },
  'calibrate.so101.range': {
    title: 'Xoay từng khớp hết hành trình',
    body: 'Lần lượt xoay từng khớp hết cỡ về hai phía, kể cả gripper. Cột min/max cập nhật ngay khi bạn xoay. Khớp wrist_roll quay đủ vòng nên không cần đo.',
    action: 'Bắt đầu ghi',
  },
  'calibrate.m1.prepare': {
    title: 'Đỡ hai tay, tắt lực giữ cả 18 servo',
    body: 'Platform tắt torque cả 18 servo (15 khớp và 3 bánh xe, trên ba bus) rồi kiểm đủ 18 servo đúng ID. Hai tay sẽ thả lỏng: đỡ cả hai tay trước khi bấm. Lift khoá, không nhúc nhích.',
    action: 'Đã đỡ tay, kiểm 18 servo',
  },
  'calibrate.m1.zero': {
    title: 'Đặt hai tay ở tư thế chuẩn',
    body: 'Đưa hai tay về tư thế chuẩn: vai hạ hết, khuỷu gập 102°, cổ tay gập 68°, yaw và cuộn cổ tay ở 0, như ảnh tư thế home trong hướng dẫn M1. Platform đọc 12 servo quay; servo nào lệch tư thế chuẩn quá 15° thì bị từ chối để bạn kiểm tra lại.',
    action: 'Đã đặt tư thế chuẩn, đo zero',
  },
  'calibrate.m1.gripper_range': {
    title: 'Đóng mở hết cỡ hai kẹp',
    body: 'Đóng hết rồi mở hết lần lượt kẹp trái và kẹp phải. Cột min/max cập nhật ngay khi bạn bóp kẹp. Lift và bánh xe không calibrate.',
    action: 'Bắt đầu ghi',
  },
  // Faibot M1 bản gọn: quy trình LeRobot như SO-101 cho cả hai tay (plugin `faibot_m1_lite`, tiền tố `calibrate.m1lite`).
  'calibrate.m1lite.prepare': {
    title: 'Đỡ hai tay, tắt lực giữ',
    body: 'Platform tắt torque mọi servo của hai tay và ba bánh xe (theo file cấu hình servo của robot), lưu calibration đang có trên servo để huỷ được giữa chừng. Hai tay sẽ thả lỏng: đỡ cả hai tay trước khi bấm. Lift không calibrate ở đây: lift về gốc mỗi phiên ở màn Teleop.',
    action: 'Đã đỡ hai tay, bắt đầu',
  },
  'calibrate.m1lite.center': {
    title: 'Đặt hai tay ở giữa hành trình',
    body: 'Torque đã tắt. Đưa mọi khớp của cả hai tay về khoảng giữa hành trình (như tư thế giữa của SO-101), giữ yên rồi bấm. Platform ghi vị trí này làm gốc cho từng servo, kể cả servo thứ hai nếu khớp vai hay khuỷu là cặp ghép đôi.',
    action: 'Đã đặt giữa hai tay, ghi vị trí',
  },
  'calibrate.m1lite.range': {
    title: 'Xoay từng khớp của hai tay hết hành trình',
    body: 'Lần lượt xoay từng khớp của tay trái rồi tay phải hết cỡ về hai phía, kể cả hai kẹp. Cột min/max cập nhật ngay khi bạn xoay. Xoay cổ tay (wrist_roll) quay đủ vòng, ba bánh xe ghi cố định 0–4095, nên không cần đo.',
    action: 'Bắt đầu ghi',
  },
};

/** Hướng dẫn cho khoá chưa biết: vẫn đọc được, kèm khoá để tra. */
export function stepText(key: string): StepText {
  return (
    STEP_TEXTS[key] ?? {
      title: 'Bước tiếp theo',
      body: `Làm theo hướng dẫn của loại tay này (khoá ${key}).`,
      action: 'Chạy bước này',
    }
  );
}

/** Cảnh báo khi vào phiên hỏng mà runtime đã nhả torque follower (README runtime, "Vào phiên lỗi thì nhả torque"). */
export const ENTRY_RELEASED_TITLE =
  'Không vào được phiên, tay đã nhả lực. Đỡ tay trước khi thử lại.';

/** Nhắc trước nút bắt đầu phiên (teleop, ghi, chạy policy). */
export const ENTRY_RELEASE_NOTE =
  'Đặt tay ở tư thế thấp hoặc đỡ tay: nếu vào phiên lỗi, tay sẽ nhả lực.';

/** Cảnh báo khi dừng khẩn xảy ra giữa lúc calibrate, bản chụp calibration chưa ghi lại (`restorePending`). */
export const RESTORE_PENDING_TEXT = {
  title: 'Calibrate đang dở: bật nguồn tay robot và bấm Reset trước khi dùng',
  hint: 'Servo có thể đang giữ offset ghi dở. Reset (nút Đặt lại) ghi lại calibration cũ xuống servo; chưa xong thì đừng teleop hay calibrate tay này.',
} as const;

export const FAULT_LABEL: Readonly<Record<StudioSimFault, string>> = {
  none: 'Không có lỗi',
  overheat: 'Servo elbow_flex quá nhiệt',
  low_voltage: 'Điện áp nguồn thấp',
  disconnect: 'Rút cáp USB',
  motor_missing: 'Thiếu servo wrist_flex',
  bus_timeout: 'Servo không trả lời',
  stuck_joint: 'Khớp wrist_flex kẹt khi calibrate',
  pair_mismatch: 'Hai servo vai trái lệch nhau',
  servo_overload: 'Servo left_shoulder quá tải',
  wheel_torque_on: 'Ba bánh xe đang bật torque',
  outside_soft_limits: 'Cổ tay gập trái ngoài giới hạn mềm',
  right_arm_pushed: 'Người đẩy tay phải đang giữ lực',
  lift_raised: 'Lift bị nâng 0,1 m từ ngoài',
};

/**
 * Lỗi giả trên Faibot M1 v0.5 ảo: servo nhận lỗi theo `M1_SIM_FAULTS` của runtime/worker (vai trái, yaw cổ tay trái,
 * khuỷu trái), khác SO-101. Lỗi không có ở đây dùng nhãn chung.
 */
const M1_FAULT_LABEL: Readonly<Partial<Record<StudioSimFault, string>>> = {
  overheat: 'Servo left_shoulder quá nhiệt',
  low_voltage: 'Servo left_shoulder báo điện áp thấp',
  motor_missing: 'Thiếu servo left_wrist_yaw',
  stuck_joint: 'Khuỷu trái kẹt lệch tư thế chuẩn khi calibrate',
};

/** Lỗi giả chung trên Faibot M1 bản gọn ảo: rơi vào servo cổ tay gập trái (`arm_left_wrist_flex`). */
const M1_LITE_GENERIC_LABEL: Readonly<Partial<Record<StudioSimFault, string>>> = {
  overheat: 'Servo arm_left_wrist_flex quá nhiệt',
  low_voltage: 'Servo arm_left_wrist_flex báo điện áp thấp',
  motor_missing: 'Mất nguồn servo arm_left_wrist_flex',
  stuck_joint: 'Khớp arm_left_wrist_flex kẹt',
  disconnect: 'Rút cáp USB cả hai bus',
};

/** Lỗi giả riêng của Faibot M1 bản gọn ảo (`simM1LiteFault`). */
export const M1_LITE_FAULT_LABEL: Readonly<Record<M1LiteSimFault, string>> = {
  none: 'Không có lỗi',
  wheel_stall: 'Bánh sau kẹt',
  lift_stall: 'Lift kẹt khi về gốc',
  lift_read_drop: 'Lift mất gói đọc vị trí',
  power_loss_servo: 'Mất nguồn servo arm_right_wrist_flex',
  power_loss_bus: 'Mất nguồn cả bus tay phải',
};

/**
 * Lỗi giả chọn được theo loại tay: lỗi theo loại thiết bị (bánh xe, lift, đẩy tay) chỉ có ở Faibot M1. M1 v0.5 mỗi khớp
 * một servo nên không có lệch cặp (`pair_mismatch`, runtime từ chối).
 */
export function simFaultsFor(
  type: string | undefined,
  all: readonly StudioSimFault[],
): StudioSimFault[] {
  return type === 'faibot_m1'
    ? all.filter((f) => f !== 'pair_mismatch')
    : all.filter((f) => !(DEVICE_SIM_FAULTS as readonly string[]).includes(f));
}

/** Tên lỗi giả theo loại tay. */
export function faultLabel(f: StudioSimFault, type: string | undefined): string {
  const own =
    type === 'faibot_m1'
      ? M1_FAULT_LABEL[f]
      : type === 'faibot_m1_lite' || type === 'faibot_m1_lite_tram_ban'
        ? M1_LITE_GENERIC_LABEL[f]
        : undefined;
  return own ?? FAULT_LABEL[f];
}

/** Số kiểu Việt: dấu phẩy thập phân. */
export function fmt(v: number, digits = 1): string {
  return v
    .toFixed(digits)
    .replace('.', ',')
    .replace(/^-0(,0+)?$/, '0$1');
}

/**
 * Câu cho cảnh báo servo (`runtime.servo`, WP-210) theo bit lỗi của gói trả lời: OVERHEAT → `bus.overheat`,
 * VOLTAGE → `bus.low_voltage`, OVERLOAD → `bus.stall`, ANGLE/OVERELE → `bus.servo_status`.
 */
export const SERVO_WARNING_TEXT: Readonly<
  Record<'bus.overheat' | 'bus.low_voltage' | 'bus.stall' | 'bus.servo_status', string>
> = {
  'bus.overheat': 'đang báo quá nhiệt',
  'bus.low_voltage': 'báo điện áp nguồn thấp',
  'bus.stall': 'báo quá tải (khớp bị ghì hoặc kẹt)',
  'bus.servo_status': 'báo vượt góc hoặc quá dòng',
};

/** Tiêu đề và gợi ý của hai ngăn cảnh báo servo (PLAN 3.9 mục 1c). */
export const SERVO_PANEL_TEXT = {
  entry: {
    title: 'Servo đang nóng lúc vào phiên',
    hint: 'Nhiệt độ đọc ngay trước khi bật torque. Từ 60 °C Platform nhắc; từ 70 °C hoặc khi servo tự báo quá nhiệt thì không cho vào phiên. Cho tay nghỉ vài phút, tránh giữ tay ở tư thế chịu tải lâu.',
  },
  loop: {
    title: 'Servo báo lỗi trong lúc chạy',
    hint: 'Phiên vẫn chạy. Nếu follower báo quá nhiệt liên tục 1 giây, Platform dừng phiên và giữ vị trí rồi nhả torque. Giảm tải, đỡ tay máy và để servo nguội.',
  },
} as const;
