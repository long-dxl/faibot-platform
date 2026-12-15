// SPDX-License-Identifier: Apache-2.0
// Plugin SO-101 (leader, follower) theo `SOFollower`/`SOLeader` của LeRobot 0.6.1: 6 servo STS3215 ID 1–6,
// khớp thân quy đổi theo độ (`use_degrees=True` mặc định), gripper 0–100, calibrate kiểu LeRobot.
import { PLUGIN_API_VERSION, type ArmPlugin, type JointSpec } from '@faibotic/contracts';
import { FeetechCalibration } from '../../calibration.ts';
import {
  FeetechArmDevice,
  REAL_CLOCK,
  type ConfigureProfile,
  type DeviceClock,
} from '../../device.ts';
import { HalError } from '../../errors.ts';

/** Tên khớp SO-101 theo thứ tự ID, như LeRobot. */
export const SO101_JOINTS = [
  'shoulder_pan',
  'shoulder_lift',
  'elbow_flex',
  'wrist_flex',
  'wrist_roll',
  'gripper',
] as const;

/**
 * `SOFollower.configure` 0.6.1: Operating_Mode = POSITION, P/I/D theo `SOFollowerConfig`
 * (`position_p/i/d_coefficient` = 16/0/32); gripper thêm Max_Torque_Limit 500, Protection_Current 250,
 * Overload_Torque 25. Bật lại torque ở cuối.
 */
const FOLLOWER_CONFIGURE: ConfigureProfile = {
  torqueAfter: true,
  motor: (j) => [
    ['Operating_Mode', 0],
    ['P_Coefficient', 16],
    ['I_Coefficient', 0],
    ['D_Coefficient', 32],
    ...(j.name === 'gripper'
      ? ([
          ['Max_Torque_Limit', 500],
          ['Protection_Current', 250],
          ['Overload_Torque', 25],
        ] as const)
      : []),
  ],
};

/** `SOLeader.configure` 0.6.1: Operating_Mode = POSITION; torque để tắt. */
const LEADER_CONFIGURE: ConfigureProfile = {
  torqueAfter: false,
  motor: () => [['Operating_Mode', 0]],
};

/**
 * Hạn mỗi lần đọc/ghi của vòng nóng (ms). Ước lượng: adapter USB có bộ đệm trễ (FTDI mặc định 16 ms, chip trên
 * bo của kit chưa đo); đo p99 một lượt SYNC_READ trên kit rồi đặt lại.
 */
export const SO101_HOT_IO_TIMEOUT_MS = 12;

/** Tuỳ chọn tạo plugin SO-101. */
export interface So101Options {
  /** `true` (mặc định, như LeRobot): khớp thân theo độ; `false`: −100…100. */
  readonly useDegrees?: boolean;
  /** Đồng hồ cho thiết bị (bus ảo đồng hồ giả trong test). */
  readonly clock?: DeviceClock;
}

/** Tạo plugin SO-101 cho vai trò `follower` hoặc `leader`. */
export function createSo101Plugin(role: 'follower' | 'leader', o: So101Options = {}): ArmPlugin {
  const body = (o.useDegrees ?? true) ? 'degrees' : 'range_m100_100';
  const joints: readonly JointSpec[] = SO101_JOINTS.map((name, i) => ({
    name,
    motorId: i + 1,
    model: 'sts3215',
    norm: name === 'gripper' ? 'range_0_100' : body,
  }));
  const clock = o.clock ?? REAL_CLOCK;
  const calibration = new FeetechCalibration({
    messagePrefix: 'calibrate.so101',
    fullTurn: ['wrist_roll'],
  });
  return {
    pluginApiVersion: PLUGIN_API_VERSION,
    type: `so101_${role}`,
    joints,
    capabilities: {
      torqueControl: role === 'follower',
      autoCalibrate: false,
      backdrivable: true,
      buses: ['main'],
      hotIoTimeoutMs: SO101_HOT_IO_TIMEOUT_MS,
      // Kẹp giữ vật chặt bật bảo vệ quá tải (Overload_Torque 25 % theo LeRobot): chỉ cảnh báo, không fault.
      ...(role === 'follower' ? { stallWarnOnly: ['gripper'] } : {}),
    },
    connect: (ctx) => {
      if (!ctx.transports['main']) {
        return Promise.reject(
          new HalError('hal.motor_missing', 'thiếu transport bus main', { bus: 'main' }),
        );
      }
      return Promise.resolve(
        new FeetechArmDevice(joints, ctx.transports, clock, {
          validate: (c) => calibration.validate(c),
          configure: role === 'follower' ? FOLLOWER_CONFIGURE : LEADER_CONFIGURE,
          hotIoTimeoutMs: SO101_HOT_IO_TIMEOUT_MS,
        }),
      );
    },
    calibration,
  };
}

/** SO-101 follower mặc định (đồng hồ thật). */
export const so101Follower: ArmPlugin = createSo101Plugin('follower');
/** SO-101 leader mặc định (đồng hồ thật). */
export const so101Leader: ArmPlugin = createSo101Plugin('leader');
