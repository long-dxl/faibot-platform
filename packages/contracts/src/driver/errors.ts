// SPDX-License-Identifier: Apache-2.0
// Mã lỗi miền `bus`, `hal`, `runtime` (C7, phần của driver). Thông điệp tiếng Việt nằm ở Studio.
import type { ErrorCodeOf } from '../infra/errors.ts';

/** Mã lỗi bus; khớp danh sách lỗi giả của `VirtualStsBus`. */
export const BUS_ERROR_CODES = [
  /**
   * Servo không trả lời trong hạn. Giữa phiên: không lần đọc follower nào thành công quá `SafetyConfig.watchdogMs` (servo
   * im lặng, đứt dây tới một servo) thì runtime vào `fault` với mã này, `detail.reason = 'no_feedback'`, `detail.missing`
   * là ID im lặng (nếu bus biết), rồi giữ vị trí và tắt lực sau hạn giữ.
   */
  'bus.timeout',
  'bus.checksum',
  'bus.id_mismatch',
  'bus.id_duplicate',
  'bus.garbage',
  'bus.low_voltage',
  'bus.overheat',
  /**
   * Servo quá tải hay kẹt (bit OVERLOAD). Khớp tay follower giữ bit ≥ 200 ms: runtime vào `fault` với mã này
   * (`detail`: role, motor, sinceMs, reads), trừ motor plugin khai ở `ArmCapabilities.stallWarnOnly` (kẹp: chỉ cảnh
   * báo). Thiết bị tự phát hiện kẹt và đã chốt lỗi (bánh đế có lệnh mà không quay hay báo OVERLOAD: `wheel_stall`,
   * `wheel_overload`; lift có lệnh mà không đi hay báo OVERLOAD: `lift_stall`, `lift_overload`) thì kèm
   * `detail.latched = 1`, `detail.motor`, `detail.reason`: runtime xử như lỗi thiết bị tự chốt (vào `fault` ngay,
   * `reset` gỡ chốt).
   */
  'bus.stall',
  'bus.disconnected',
  'bus.port_closed',
  /** Host từ chối ghi thanh ghi `readOnly` trước khi gửi. */
  'bus.register_read_only',
  /** Byte trạng thái của servo có bit lỗi chưa có mã riêng (ANGLE, OVERELE). */
  'bus.servo_status',
  /** Giá trị ghi vượt biên của thanh ghi (sign-magnitude hoặc số không dấu) hoặc không hữu hạn; chặn trước khi gửi. */
  'bus.value_out_of_range',
  /** Lệnh sai trước khi gửi: ID ngoài 0–252, danh sách ID rỗng hoặc trùng, gói quá 250 byte, số lần thử lại sai. */
  'bus.invalid_argument',
  /** Bus đang bị chốt dừng khẩn: lệnh thường bị từ chối tới khi `resume()`. */
  'bus.halted',
] as const satisfies readonly ErrorCodeOf<'bus'>[];

/** Một mã lỗi bus đã khai báo. */
export type BusError = (typeof BUS_ERROR_CODES)[number];

/** Mã lỗi HAL (calibrate, chẩn đoán, plugin). */
export const HAL_ERROR_CODES = [
  'hal.motor_missing',
  'hal.wrong_model',
  'hal.calibration_invalid',
  'hal.calibration_mismatch',
  'hal.plugin_api_version',
  /** Đọc trạng thái hoặc gửi lệnh khi tay chưa có calibration (như RuntimeError của `_normalize`). */
  'hal.not_calibrated',
  /** Ghi EEPROM (calibration) khi còn motor bật torque: từ chối, không ghi gì. */
  'hal.torque_on',
  /**
   * Hai servo của một khớp ghép đôi lệch nhau quá ngưỡng, hoặc một servo của cặp im lặng hay báo lỗi; thiết bị
   * tắt torque cả cặp và chốt lỗi tới `clearFault` (`detail`: `joint`, `diffDeg`, `reason`). `clearFault` chỉ
   * xoá chốt; `setTorque(true)` kiểm lại cặp và ném lại mã này nếu cặp vẫn lệch.
   */
  'hal.pair_mismatch',
  /** Bật torque khi tay đang ngoài giới hạn mềm (`JointSpec.limits`): từ chối, không bật servo nào. */
  'hal.out_of_soft_limits',
  /** Đọc lại cấu hình vừa ghi (`Torque_Limit`, `Lock`) không trùng giá trị đã ghi. */
  'hal.config_mismatch',
  /** Bật torque không đủ servo; thiết bị đã tắt lại torque mọi servo của tay. */
  'hal.torque_enable_failed',
  /** Quá `base.watchdogMs` không có lệnh vận tốc mới: đế đã về 0 qua dốc phanh. */
  'hal.base_watchdog',
  /** Lệnh lift khi lift chưa về gốc (hoặc mất gốc sau fault, dừng khẩn, mất nguồn, ngắt): từ chối, không ghi gì tới lift. */
  'hal.lift_not_homed',
  /** Đích lift ngoài `lift.minMm`/`maxMm` hoặc vượt độ cao đọc quá `lift.maxLeadMm`: đã kẹp (`detail`: `targetMm`, `heightMm`). */
  'hal.lift_limit',
  /** Về gốc lift quá `lift.homingTimeoutMs` hoặc kẹt: lift tắt torque, về "chưa về gốc". */
  'hal.lift_homing_timeout',
] as const satisfies readonly ErrorCodeOf<'hal'>[];

/** Một mã lỗi HAL đã khai báo. */
export type HalError = (typeof HAL_ERROR_CODES)[number];

/** Mã lỗi runtime (phiên, lịch 30 Hz, an toàn). */
export const RUNTIME_ERROR_CODES = [
  'runtime.busy',
  /** Lệnh không hợp với trạng thái phiên hiện tại (chỉ nghĩa này; tham số sai dùng `runtime.invalid_argument`). */
  'runtime.invalid_state',
  /** Tham số sai: fps, `SafetyConfig`, loại plugin lạ, thiếu bus. */
  'runtime.invalid_argument',
  /** `JointMap` không hợp với hai tay đang kết nối (khớp lạ, thiếu khớp, scale không hữu hạn). */
  'runtime.invalid_joint_map',
  /** Lỗi ngoài dự kiến trong control.worker; không `retryable`, không đưa `message` gốc ra UI. */
  'runtime.internal',
  'runtime.deadline_missed',
  'runtime.throttled',
  'runtime.watchdog',
  'runtime.estop',
  /** Dừng khẩn chưa xác nhận tắt được torque ở mọi motor (`detail`: tay, motor, `sent`). */
  'runtime.estop_incomplete',
  /** Recorder không trả lời `open` trong 5 s, hoặc im quá 1 s lúc đang ghi hay đang lưu (C5 record). */
  'runtime.recorder_unavailable',
  /** Lệnh chuyển động có số thứ tự cũ hoặc đã hết hạn sống: bỏ (`detail`: `source`, `seq`). */
  'runtime.motion_source_stale',
  /** Hai nguồn lệnh cùng giữ deadman với lệnh khác nhau: đế dừng tới khi chỉ còn một nguồn. */
  'runtime.motion_source_conflict',
  /** Lệnh giữ bị bỏ vì đang chờ nhả sau dừng khẩn/`reset` (mọi nguồn phải nhả rồi bấm lại). */
  'runtime.motion_locked',
] as const satisfies readonly ErrorCodeOf<'runtime'>[];

/** Một mã lỗi runtime đã khai báo. */
export type RuntimeError = (typeof RUNTIME_ERROR_CODES)[number];
