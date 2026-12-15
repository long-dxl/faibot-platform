// SPDX-License-Identifier: Apache-2.0
// Sinh tự động bởi tooling/m1-sync.mjs từ web-assets/joints.json của repo faibotic-m1, commit b690e938bd24ad79c2d5386cbcdf179b07ef9239.
// sha256 nguồn 69b611b0a56f4f55c64f19d26bce7fd5c661b73a5e7ff57d33c0eb0bd418b897. Đừng sửa tay: chạy lại lệnh đồng bộ.
// Phạm vi: số theo đúng commit robot đã ghim, không gồm thay đổi chưa commit của repo robot.
// Giới hạn mềm trong joints.json lấy từ sdk/faibotic/spec.py cùng commit; m1-sync đã so từng số trước khi sinh.
// Đơn vị: khớp quay rad (kèm độ), kẹp % (0 đóng, 100 mở), lift m. Bảng ghép theo độ, nội suy như spec.elbow_max
// (tuyến tính, kẹp hai đầu), spec.wrist_max (nhỏ nhất bốn nút quanh tư thế) và spec.wrist_yaw_range (hẹp nhất hai
// nút gập kề).

export const M1_JOINTS_SOURCE = {
  repo: 'faibotic-m1',
  commit: 'b690e938bd24ad79c2d5386cbcdf179b07ef9239',
  file: 'web-assets/joints.json',
  sha256: '69b611b0a56f4f55c64f19d26bce7fd5c661b73a5e7ff57d33c0eb0bd418b897',
  schema: 'faibot-m1-joints/2',
} as const;

/** Giới hạn mềm của một khớp theo `joints.json`. */
export interface M1JointLimitGen {
  readonly node: string;
  readonly type: 'revolute' | 'prismatic';
  readonly unit: 'rad' | 'pct' | 'm';
  readonly limitSoft: readonly [number, number];
  readonly limitSoftDeg?: readonly [number, number];
}

/** 15 khớp theo thứ tự trong `joints.json`. */
export const M1_JOINT_LIMITS: Readonly<Record<string, M1JointLimitGen>> = {
  lift: { node: 'lift', type: 'prismatic', unit: 'm', limitSoft: [0, 0.45] },
  left_pan: {
    node: 'left_pan',
    type: 'revolute',
    unit: 'rad',
    limitSoft: [-1.2217304763960306, 1.2217304763960306],
    limitSoftDeg: [-70, 70],
  },
  left_shoulder: {
    node: 'left_shoulder',
    type: 'revolute',
    unit: 'rad',
    limitSoft: [-1.3962634015954636, 0.8464846872172498],
    limitSoftDeg: [-80, 48.5],
  },
  left_elbow: {
    node: 'left_elbow',
    type: 'revolute',
    unit: 'rad',
    limitSoft: [-0.17453292519943295, 2.2165681500327987],
    limitSoftDeg: [-10, 127],
  },
  left_wrist_flex: {
    node: 'left_wrist_flex',
    type: 'revolute',
    unit: 'rad',
    limitSoft: [-1.3526301702956054, 1.2217304763960306],
    limitSoftDeg: [-77.5, 70],
  },
  left_wrist_yaw: {
    node: 'left_wrist_yaw',
    type: 'revolute',
    unit: 'rad',
    limitSoft: [-1.413716694115407, 1.3962634015954636],
    limitSoftDeg: [-81, 80],
  },
  left_wrist_roll: {
    node: 'left_wrist_roll',
    type: 'revolute',
    unit: 'rad',
    limitSoft: [-2.792526803190927, 2.792526803190927],
    limitSoftDeg: [-160, 160],
  },
  left_gripper: { node: 'left_gripper', type: 'revolute', unit: 'pct', limitSoft: [0, 100] },
  right_pan: {
    node: 'right_pan',
    type: 'revolute',
    unit: 'rad',
    limitSoft: [-1.2217304763960306, 1.2217304763960306],
    limitSoftDeg: [-70, 70],
  },
  right_shoulder: {
    node: 'right_shoulder',
    type: 'revolute',
    unit: 'rad',
    limitSoft: [-1.3962634015954636, 0.8464846872172498],
    limitSoftDeg: [-80, 48.5],
  },
  right_elbow: {
    node: 'right_elbow',
    type: 'revolute',
    unit: 'rad',
    limitSoft: [-0.17453292519943295, 2.2165681500327987],
    limitSoftDeg: [-10, 127],
  },
  right_wrist_flex: {
    node: 'right_wrist_flex',
    type: 'revolute',
    unit: 'rad',
    limitSoft: [-1.3526301702956054, 1.2217304763960306],
    limitSoftDeg: [-77.5, 70],
  },
  right_wrist_yaw: {
    node: 'right_wrist_yaw',
    type: 'revolute',
    unit: 'rad',
    limitSoft: [-1.413716694115407, 1.3962634015954636],
    limitSoftDeg: [-81, 80],
  },
  right_wrist_roll: {
    node: 'right_wrist_roll',
    type: 'revolute',
    unit: 'rad',
    limitSoft: [-2.792526803190927, 2.792526803190927],
    limitSoftDeg: [-160, 160],
  },
  right_gripper: { node: 'right_gripper', type: 'revolute', unit: 'pct', limitSoft: [0, 100] },
};

/** `couplings` của `joints.json` (độ). */
export const M1_COUPLINGS = {
  panSoftMaxDeg: 70,
  elbowMax: {
    shoulderDeg: [-80, -32, -16, 0, 8, 16, 24, 32, 36, 40, 44, 48.5],
    maxDeg: [127, 127, 119, 111, 104.6, 98.2, 91.8, 85.4, 82.2, 79, 74, 62],
  },
  wristMax: {
    shoulderDeg: [-80, 0, 30, 40, 48.5],
    elbowDeg: [-10, 70, 100, 110, 120, 127],
    maxDeg: [
      [87, 87, 87, 87, 87, 74.5],
      [87, 87, 87, 82, 62, 47],
      [87, 87, 87, 59.5, 54.5, 49.5],
      [87, 87, 82, 59.5, 57, 39.5],
      [87, 87, 67, 62, 57, 22],
    ],
  },
  wristYaw: {
    flexDeg: [-77.5, 10, 20, 30, 40, 50, 60, 65, 70],
    minDeg: [-81, -81, -81, -81, -81, -81, -81, -80, -78.5],
    maxDeg: [80, 80, 62.5, 42, 27.5, 19, 11, 6.5, 1.5],
  },
} as const;

/** Tư thế đặt tên của `joints.json` (rad, %, m). */
export const M1_POSES: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  home: {
    left_pan: 0,
    left_shoulder: -1.396263,
    left_elbow: 1.780236,
    left_wrist_flex: 1.186824,
    left_wrist_yaw: 0,
    left_wrist_roll: 0,
    left_gripper: 100,
    right_pan: 0,
    right_shoulder: -1.396263,
    right_elbow: 1.780236,
    right_wrist_flex: 1.186824,
    right_wrist_yaw: 0,
    right_wrist_roll: 0,
    right_gripper: 100,
    lift: 0,
  },
  ready: {
    left_pan: 0,
    left_shoulder: -0.523599,
    left_elbow: 1.22173,
    left_wrist_flex: 0.174533,
    left_wrist_yaw: 0,
    left_wrist_roll: 0,
    left_gripper: 100,
    right_pan: 0,
    right_shoulder: -0.523599,
    right_elbow: 1.22173,
    right_wrist_flex: 0.174533,
    right_wrist_yaw: 0,
    right_wrist_roll: 0,
    right_gripper: 100,
    lift: 0.2,
  },
  straight: {
    left_pan: 0,
    left_shoulder: 0,
    left_elbow: 0,
    left_wrist_flex: 0,
    left_wrist_yaw: 0,
    left_wrist_roll: 0,
    left_gripper: 100,
    right_pan: 0,
    right_shoulder: 0,
    right_elbow: 0,
    right_wrist_flex: 0,
    right_wrist_yaw: 0,
    right_wrist_roll: 0,
    right_gripper: 100,
    lift: 0.25,
  },
  reach: {
    left_pan: 0,
    left_shoulder: -0.087266,
    left_elbow: 0.523599,
    left_wrist_flex: 0.174533,
    left_wrist_yaw: 0,
    left_wrist_roll: 0,
    left_gripper: 100,
    right_pan: 0,
    right_shoulder: -0.087266,
    right_elbow: 0.523599,
    right_wrist_flex: 0.174533,
    right_wrist_yaw: 0,
    right_wrist_roll: 0,
    right_gripper: 100,
    lift: 0,
  },
  rest: {
    left_pan: 0,
    left_shoulder: 0.523599,
    left_elbow: 1.745329,
    left_wrist_flex: 0.349066,
    left_wrist_yaw: 0,
    left_wrist_roll: 0,
    left_gripper: 100,
    right_pan: 0,
    right_shoulder: 0.523599,
    right_elbow: 1.745329,
    right_wrist_flex: 0.349066,
    right_wrist_yaw: 0,
    right_wrist_roll: 0,
    right_gripper: 100,
    lift: 0.45,
  },
};
