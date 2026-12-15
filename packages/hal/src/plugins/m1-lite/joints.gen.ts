// SPDX-License-Identifier: Apache-2.0
// Sinh tự động bởi tooling/m1lite-sync.mjs từ web-assets/joints.json của repo faibotic-m1, commit 4aaaa56be625281e9bd176f5d6fbb872ef21d69c.
// sha256 nguồn 5d7c0913e8df3a4cc9f4a77a57261d02108c8d8a0b78cec5e9974e77050b3d96. Đừng sửa tay: chạy lại lệnh đồng bộ.
// Phạm vi: số theo đúng commit robot đã ghim, không gồm thay đổi chưa commit của repo robot.
// Giới hạn mềm và bảng ghép P-L vẫn lấy của P-A (DK-N38, chưa xác nhận trên P-L): số TẠM, cờ phần cứng giữ tắt.
// Số theo hệ SDK của robot (độ quanh tư thế 0 của SDK; vai 0 = duỗi ngang ra trước, dương = gập xuống), CHƯA phải
// độ LeRobot: spec.ts quy đổi theo tư thế calibrate. Kẹp % (0 hai ngón chạm, 100 mở; hàm quay % / 100 · openRad
// quanh axis), lift mm. Bảng ghép theo độ SDK, nội
// suy như spec.elbow_max (tuyến tính, kẹp hai đầu) và spec.wrist_max (nhỏ nhất bốn nút quanh tư thế).

export const M1_LITE_JOINTS_SOURCE = {
  repo: 'faibotic-m1',
  commit: '4aaaa56be625281e9bd176f5d6fbb872ef21d69c',
  file: 'web-assets/joints.json',
  sha256: '5d7c0913e8df3a4cc9f4a77a57261d02108c8d8a0b78cec5e9974e77050b3d96',
  schema: 'faibot-m1-joints/2',
} as const;

/** Một khớp của robot theo khoá core. */
export interface M1LiteSdkJointGen {
  /** Tên khớp trong SDK và `joints.json`. */
  readonly sdkJoint: string;
  /** Node của `m1-lite.glb` mà khớp lái. */
  readonly node: string;
  readonly type: 'revolute' | 'prismatic';
  /** Trục trong hệ node cha (hệ CAD). */
  readonly axis: readonly [number, number, number];
  readonly unit: 'deg' | 'pct' | 'mm';
  /** Giới hạn mềm theo `unit`, hệ SDK. */
  readonly limitSoft: readonly [number, number];
  /** Kẹp hàm quay: góc hàm (rad) ứng với 100 %. */
  readonly openRad?: number;
  /** Kẹp: khoảng cách đầu hai ngón (m) khi mở 100 %. */
  readonly maxTipGapM?: number;
}

/** 12 khớp tay (thứ tự feature) rồi lift. */
export const M1_LITE_SDK_JOINTS: Readonly<Record<string, M1LiteSdkJointGen>> = {
  arm_left_shoulder_pan: {
    sdkJoint: 'left_pan',
    node: 'left_pan',
    type: 'revolute',
    axis: [0, 0, 1],
    unit: 'deg',
    limitSoft: [-70, 70],
  },
  arm_left_shoulder_lift: {
    sdkJoint: 'left_shoulder',
    node: 'left_shoulder',
    type: 'revolute',
    axis: [0, 1, 0],
    unit: 'deg',
    limitSoft: [-80, 48.5],
  },
  arm_left_elbow_flex: {
    sdkJoint: 'left_elbow',
    node: 'left_elbow',
    type: 'revolute',
    axis: [0, 1, 0],
    unit: 'deg',
    limitSoft: [-10, 127],
  },
  arm_left_wrist_flex: {
    sdkJoint: 'left_wrist_flex',
    node: 'left_wrist_flex',
    type: 'revolute',
    axis: [0, 1, 0],
    unit: 'deg',
    limitSoft: [-77.5, 87.5],
  },
  arm_left_wrist_roll: {
    sdkJoint: 'left_wrist_roll',
    node: 'left_wrist_roll',
    type: 'revolute',
    axis: [1, 0, 0],
    unit: 'deg',
    limitSoft: [-160, 160],
  },
  arm_left_gripper: {
    sdkJoint: 'left_gripper',
    node: 'left_gripper',
    type: 'revolute',
    axis: [0, 0, -1],
    unit: 'pct',
    limitSoft: [0, 100],
    openRad: 1.117010721276371,
    maxTipGapM: 0.0973,
  },
  arm_right_shoulder_pan: {
    sdkJoint: 'right_pan',
    node: 'right_pan',
    type: 'revolute',
    axis: [0, 0, 1],
    unit: 'deg',
    limitSoft: [-70, 70],
  },
  arm_right_shoulder_lift: {
    sdkJoint: 'right_shoulder',
    node: 'right_shoulder',
    type: 'revolute',
    axis: [0, 1, 0],
    unit: 'deg',
    limitSoft: [-80, 48.5],
  },
  arm_right_elbow_flex: {
    sdkJoint: 'right_elbow',
    node: 'right_elbow',
    type: 'revolute',
    axis: [0, 1, 0],
    unit: 'deg',
    limitSoft: [-10, 127],
  },
  arm_right_wrist_flex: {
    sdkJoint: 'right_wrist_flex',
    node: 'right_wrist_flex',
    type: 'revolute',
    axis: [0, 1, 0],
    unit: 'deg',
    limitSoft: [-77.5, 87.5],
  },
  arm_right_wrist_roll: {
    sdkJoint: 'right_wrist_roll',
    node: 'right_wrist_roll',
    type: 'revolute',
    axis: [1, 0, 0],
    unit: 'deg',
    limitSoft: [-160, 160],
  },
  arm_right_gripper: {
    sdkJoint: 'right_gripper',
    node: 'right_gripper',
    type: 'revolute',
    axis: [0, 0, 1],
    unit: 'pct',
    limitSoft: [0, 100],
    openRad: 1.117010721276371,
    maxTipGapM: 0.0973,
  },
  'lift_axis.height_mm': {
    sdkJoint: 'lift',
    node: 'lift',
    type: 'prismatic',
    axis: [0, 0, 1],
    unit: 'mm',
    limitSoft: [0, 450],
  },
};

/** `couplings` của `joints.json` (độ SDK). */
export const M1_LITE_COUPLINGS = {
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
} as const;

/** Tư thế đặt tên (độ SDK, %, mm). */
export const M1_LITE_SDK_POSES: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  home: {
    arm_left_shoulder_pan: 0,
    arm_left_shoulder_lift: -80,
    arm_left_elbow_flex: 93,
    arm_left_wrist_flex: 87,
    arm_left_wrist_roll: 0,
    arm_left_gripper: 100,
    arm_right_shoulder_pan: 0,
    arm_right_shoulder_lift: -80,
    arm_right_elbow_flex: 93,
    arm_right_wrist_flex: 87,
    arm_right_wrist_roll: 0,
    arm_right_gripper: 100,
    'lift_axis.height_mm': 0,
  },
  ready: {
    arm_left_shoulder_pan: 0,
    arm_left_shoulder_lift: -30,
    arm_left_elbow_flex: 70,
    arm_left_wrist_flex: 10,
    arm_left_wrist_roll: 0,
    arm_left_gripper: 100,
    arm_right_shoulder_pan: 0,
    arm_right_shoulder_lift: -30,
    arm_right_elbow_flex: 70,
    arm_right_wrist_flex: 10,
    arm_right_wrist_roll: 0,
    arm_right_gripper: 100,
    'lift_axis.height_mm': 200,
  },
  straight: {
    arm_left_shoulder_pan: 0,
    arm_left_shoulder_lift: 0,
    arm_left_elbow_flex: 0,
    arm_left_wrist_flex: 0,
    arm_left_wrist_roll: 0,
    arm_left_gripper: 100,
    arm_right_shoulder_pan: 0,
    arm_right_shoulder_lift: 0,
    arm_right_elbow_flex: 0,
    arm_right_wrist_flex: 0,
    arm_right_wrist_roll: 0,
    arm_right_gripper: 100,
    'lift_axis.height_mm': 250,
  },
  reach: {
    arm_left_shoulder_pan: 0,
    arm_left_shoulder_lift: -5,
    arm_left_elbow_flex: 30,
    arm_left_wrist_flex: 10,
    arm_left_wrist_roll: 0,
    arm_left_gripper: 100,
    arm_right_shoulder_pan: 0,
    arm_right_shoulder_lift: -5,
    arm_right_elbow_flex: 30,
    arm_right_wrist_flex: 10,
    arm_right_wrist_roll: 0,
    arm_right_gripper: 100,
    'lift_axis.height_mm': 0,
  },
  rest: {
    arm_left_shoulder_pan: 0,
    arm_left_shoulder_lift: 30,
    arm_left_elbow_flex: 100,
    arm_left_wrist_flex: 20,
    arm_left_wrist_roll: 0,
    arm_left_gripper: 100,
    arm_right_shoulder_pan: 0,
    arm_right_shoulder_lift: 30,
    arm_right_elbow_flex: 100,
    arm_right_wrist_flex: 20,
    arm_right_wrist_roll: 0,
    arm_right_gripper: 100,
    'lift_axis.height_mm': 450,
  },
};

/** TCP trong hệ node `*_wrist_roll` theo từng tay (m). */
export const M1_LITE_TCP_BY_SIDE_M: Readonly<
  Record<'left' | 'right', readonly [number, number, number]>
> = { left: [0.09382, 0.01013, -0.00016], right: [0.09382, -0.01013, -0.00016] };
