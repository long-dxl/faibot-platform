// SPDX-License-Identifier: Apache-2.0
// Plugin tay giả 7 khớp, hai bus (WP-106, T1.6): kiểm interface `ArmPlugin` không gắn cứng với SO-101.
// Bus `base`: joint_1–joint_4 (ID 1–4); bus `wrist`: joint_5, joint_6, gripper (ID 1–3). ID trùng nhau giữa hai
// bus, nên mọi lệnh phải đi theo `JointSpec.bus`. Servo STS3215, cùng đường đọc/ghi, calibrate, dừng khẩn với
// SO-101 (`FeetechArmDevice`). Không có tay thật tương ứng: chỉ dùng với bus ảo (`VirtualFake7` của @faibotic/sim).
import { PLUGIN_API_VERSION, type ArmPlugin, type JointSpec } from '@faibotic/contracts';
import { FeetechCalibration } from '../../calibration.ts';
import { FeetechArmDevice, REAL_CLOCK, type DeviceClock } from '../../device.ts';
import { HalError } from '../../errors.ts';

/** Hai bus của tay giả. */
export const FAKE7_BUSES = ['base', 'wrist'] as const;

/** Khớp tay giả theo thứ tự: tên, bus, ID trên bus. */
export const FAKE7_JOINTS: readonly {
  readonly name: string;
  readonly bus: (typeof FAKE7_BUSES)[number];
  readonly motorId: number;
}[] = [
  { name: 'joint_1', bus: 'base', motorId: 1 },
  { name: 'joint_2', bus: 'base', motorId: 2 },
  { name: 'joint_3', bus: 'base', motorId: 3 },
  { name: 'joint_4', bus: 'base', motorId: 4 },
  { name: 'joint_5', bus: 'wrist', motorId: 1 },
  { name: 'joint_6', bus: 'wrist', motorId: 2 },
  { name: 'gripper', bus: 'wrist', motorId: 3 },
];

/** Hạn mỗi lần đọc/ghi của vòng nóng (ms), ngưỡng tạm như SO-101. */
export const FAKE7_HOT_IO_TIMEOUT_MS = 12;

/** Tuỳ chọn tạo plugin tay giả. */
export interface Fake7Options {
  /** Đồng hồ cho thiết bị (bus ảo đồng hồ giả trong test). */
  readonly clock?: DeviceClock;
}

/**
 * Tạo plugin tay giả cho vai trò `follower` hoặc `leader`. Khớp thân theo độ, gripper 0–100; `joint_6` quay đủ
 * vòng (không ghi biên độ khi calibrate, như `wrist_roll` của SO-101). `configure()` không làm gì (tay giả
 * không có bộ tham số `configure()` của LeRobot).
 */
export function createFake7Plugin(role: 'follower' | 'leader', o: Fake7Options = {}): ArmPlugin {
  const joints: readonly JointSpec[] = FAKE7_JOINTS.map((j) => ({
    name: j.name,
    motorId: j.motorId,
    model: 'sts3215',
    norm: j.name === 'gripper' ? 'range_0_100' : 'degrees',
    bus: j.bus,
  }));
  const clock = o.clock ?? REAL_CLOCK;
  const calibration = new FeetechCalibration({
    messagePrefix: 'calibrate.fake7',
    fullTurn: ['joint_6'],
  });
  return {
    pluginApiVersion: PLUGIN_API_VERSION,
    type: `fake7_${role}`,
    joints,
    capabilities: {
      torqueControl: role === 'follower',
      autoCalibrate: false,
      backdrivable: true,
      buses: FAKE7_BUSES,
      hotIoTimeoutMs: FAKE7_HOT_IO_TIMEOUT_MS,
    },
    connect: (ctx) => {
      const missing = FAKE7_BUSES.filter((b) => !ctx.transports[b]);
      if (missing.length > 0) {
        return Promise.reject(
          new HalError('hal.motor_missing', `thiếu transport bus ${missing.join(', ')}`, {
            bus: missing.join(','),
          }),
        );
      }
      return Promise.resolve(
        new FeetechArmDevice(joints, ctx.transports, clock, {
          validate: (c) => calibration.validate(c),
          hotIoTimeoutMs: FAKE7_HOT_IO_TIMEOUT_MS,
        }),
      );
    },
    calibration,
  };
}
