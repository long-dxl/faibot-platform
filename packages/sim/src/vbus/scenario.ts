// SPDX-License-Identifier: Apache-2.0
// Kịch bản thao tác tay cho calibrate trên bus ảo, tất định theo số lần SYNC_READ Present_Position (không
// theo thời gian), nên LeRobot Python (qua pty, đồng hồ thật) và Faibotic (đồng hồ giả) thấy cùng chuỗi
// vị trí. Lần đọc thứ 1 (set_half_turn_homings) thấy tư thế giữa; lần thứ k ≥ 2 thấy `path[k − 2]`; hết
// `path` thì kịch bản thôi can thiệp (servo đứng ở tư thế cuối khi tắt torque, chạy theo goal khi bật).
import type { VbusRequest, VirtualStsBus } from './bus.ts';
import { INST } from './protocol.ts';

/** Tư thế: vị trí cơ học (bước encoder) theo ID servo. */
export type Pose = Readonly<Record<string, number>>;

/** Kịch bản calibrate. */
export interface CalibrationScenario {
  /** Tư thế lúc bắt đầu (trước bước đặt giữa). */
  readonly start: Pose;
  /** Tư thế người dùng đặt ở giữa biên độ. */
  readonly center: Pose;
  /** Các tư thế khi người dùng xoay từng khớp qua hết biên độ. */
  readonly path: readonly Pose[];
}

const PRESENT_POSITION = 56;

/** Đặt vị trí cơ học của các servo theo tư thế. */
export function applyPose(bus: VirtualStsBus, pose: Pose): void {
  for (const [id, pos] of Object.entries(pose)) bus.servo(Number(id))?.setActual(pos);
}

/** Tạo hàm `onRequest` chạy kịch bản; `reads()` trả số lần SYNC_READ Present_Position đã thấy. */
export function scenarioDriver(sc: CalibrationScenario): {
  onRequest: (req: VbusRequest, bus: VirtualStsBus) => void;
  reads: () => number;
} {
  let n = 0;
  return {
    onRequest(req, bus) {
      if (req.instruction !== INST.SYNC_READ || req.params[0] !== PRESENT_POSITION) return;
      n++;
      const pose = n === 1 ? sc.center : sc.path[n - 2];
      if (pose) applyPose(bus, pose);
    },
    reads: () => n,
  };
}
