// SPDX-License-Identifier: Apache-2.0
// Bề mặt RPC giữa Platform và control.worker: `RuntimeApi` và `RuntimeEvents` của C5, cộng lệnh giả lập
// (`SimControlApi`) chỉ chạy khi tay nối qua bus ảo. Kiểu lấy từ `@faibotic/runtime/worker` (PLAN 3.5 điểm 4,
// 3.6 điểm 3), chỉ `import type`: phần tải ban đầu không chứa mã runtime.
import type {
  ArmRole,
  MethodMapOf,
  RuntimeApi,
  RuntimeDeviceApi,
  RuntimeEvents,
  RuntimeMotionApi,
  RuntimeMotionEvents,
  RuntimeRolloutApi,
  RuntimeRolloutEvents,
  RuntimeSecondLeaderApi,
  RuntimeSecondLeaderEvents,
  SessionState,
} from '@faibotic/contracts';
// Kiểu của `@faibotic/runtime/worker` đi qua control.worker.ts: chỉ file đó được nhập điểm vào này (PLAN 3.12
// mục 4). Chỉ `import type`: phần tải ban đầu không chứa mã runtime.
import type {
  DeviceSimFault as RuntimeDeviceSimFault,
  SimControlApi,
  SimFault as RuntimeSimFault,
} from './control.worker.ts';
export type { SimControlApi, SimMotion } from './control.worker.ts';

/** Trạng thái phiên C5 bản 2 (có `estopping`). */
export type { SessionState };

/** Lỗi giả trên robot ảo; `none` gỡ mọi lỗi đã đặt. Cùng danh sách `SIM_FAULTS` của runtime/worker. */
export const SIM_FAULTS = [
  'none',
  'overheat',
  'low_voltage',
  'disconnect',
  'motor_missing',
  'bus_timeout',
  'stuck_joint',
] as const satisfies readonly RuntimeSimFault[];

/** Một loại lỗi giả (kiểu của runtime). Chép mảng ở đây vì Platform không nhập giá trị từ runtime. */
export type SimFault = RuntimeSimFault;

/**
 * Lỗi giả theo loại thiết bị (tay có servo ghép đôi, Faibot M1): cùng danh sách `DEVICE_SIM_FAULTS` của
 * runtime/worker (servo nhận lỗi theo `M1_SIM_FAULTS`). Tay SO-101: runtime từ chối bằng `runtime.invalid_argument`
 * (`detail.field = 'fault'`). Chép mảng vì Platform không nhập giá trị từ runtime; `satisfies` và kiểm `_SameDevice`
 * dưới đây bắt lệch tên lúc typecheck.
 */
export const DEVICE_SIM_FAULTS = [
  'pair_mismatch',
  'servo_overload',
  'wheel_torque_on',
  'outside_soft_limits',
  'right_arm_pushed',
  'lift_raised',
] as const satisfies readonly RuntimeDeviceSimFault[];

/** Một lỗi giả theo loại thiết bị. */
export type DeviceSimFault = (typeof DEVICE_SIM_FAULTS)[number];

/** Runtime thêm lỗi giả mới mà Platform chưa chép: typecheck báo ở đây. */
type _SameDevice = [RuntimeDeviceSimFault] extends [DeviceSimFault] ? true : never;
export const DEVICE_SIM_FAULTS_MATCH_RUNTIME: _SameDevice = true;

/**
 * Lỗi giả riêng của Faibot M1 bản gọn ảo: cùng tên khoá `M1_LITE_SIM_FAULTS` của runtime/worker (`simM1LiteFault`).
 * Bánh sau kẹt, lift kẹt khi về gốc, lift lỡ gói đọc, mất nguồn một servo, mất nguồn cả bus tay phải; `none` gỡ hết.
 * Runtime không xuất kiểu tên nên chép ở đây; tên lạ bị runtime từ chối bằng `runtime.invalid_argument`.
 */
export const M1_LITE_SIM_FAULTS = [
  'none',
  'wheel_stall',
  'lift_stall',
  'lift_read_drop',
  'power_loss_servo',
  'power_loss_bus',
] as const;

/** Một lỗi giả riêng của bản gọn. */
export type M1LiteSimFault = (typeof M1_LITE_SIM_FAULTS)[number];

/** Mọi lỗi giả Platform đặt được: của runtime và theo loại thiết bị. */
export type StudioSimFault = SimFault | DeviceSimFault;

/** API control.worker phục vụ trước khi có rollout: C5 (gồm phần record, PLAN 3.7) cộng lệnh giả lập. */
export type BaseControlApi = RuntimeApi & SimControlApi;

/**
 * Toàn bộ API control.worker phục vụ: thêm phần rollout C5 (`RuntimeRolloutApi`, PLAN 3.12 mục 1), phần thiết bị
 * có calibration định dạng riêng (`RuntimeDeviceApi`, PLAN 3.15 mục C.4) và lỗi giả theo loại thiết bị.
 */
export type ControlApi = Omit<BaseControlApi, 'simFault'> &
  RuntimeRolloutApi &
  RuntimeDeviceApi &
  RuntimeMotionApi &
  RuntimeSecondLeaderApi & {
    simFault(p: { readonly role: ArmRole; readonly fault: StudioSimFault }): Promise<void>;
    /** Lỗi giả riêng của Faibot M1 bản gọn ảo (`simM1LiteFault` của runtime/worker). */
    simM1LiteFault(p: { readonly role: ArmRole; readonly fault: M1LiteSimFault }): Promise<void>;
  };

/** Bảng phương thức RPC sinh từ `ControlApi`. */
export type ControlMethods = MethodMapOf<ControlApi>;

/**
 * Sự kiện một chiều từ worker (C5, gồm `runtime.record`, `runtime.servo`, `runtime.policy`, `runtime.rollout`; bản
 * gọn thêm `runtime.motion` và `runtime.second_leader.joints`).
 */
export type ControlEvents = RuntimeEvents &
  RuntimeRolloutEvents &
  RuntimeMotionEvents &
  RuntimeSecondLeaderEvents;

/** Hàm phát sự kiện runtime nhận lúc dựng. */
export type ControlEmit = <K extends keyof ControlEvents>(
  event: K,
  payload: ControlEvents[K],
) => void;

/**
 * Hình dạng của `createControlRuntime` (`@faibotic/runtime/worker`, PLAN 3.5 điểm 4) mà Platform dùng:
 * chỉ truyền `emit`. Bộ quy đổi LeRobot do runtime tự nối (PLAN 3.6 điểm 6), Platform không truyền.
 */
export type CreateControlRuntime = (o: {
  readonly emit: RuntimeEmit;
}) => BaseControlApi &
  Partial<
    Record<
      | keyof RuntimeRolloutApi
      | keyof RuntimeDeviceApi
      | keyof RuntimeMotionApi
      | keyof RuntimeSecondLeaderApi
      | 'simM1LiteFault',
      unknown
    >
  >;

/** Hàm phát sự kiện của runtime (cùng `ControlEmit`). */
export type RuntimeEmit = ControlEmit;
