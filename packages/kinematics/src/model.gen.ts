// SPDX-License-Identifier: Apache-2.0
// Chép từ repo web, commit 3cb1bf1, src/components/sim/so101-model.ts (không đổi tới 32ce0d2).
// Sinh tự động bởi scripts/so101-glb.mjs từ tools/so101-src/so101.xml (TheRobotStudio SO-ARM100 / lerobot, Apache-2.0). Đừng sửa tay.
// Đơn vị: mét, radian; quaternion [w, x, y, z]; trục z hướng lên.
export interface BodyDef {
  name: string;
  parent: string | null;
  pos: number[];
  quat: number[];
  joint: { name: string; axis: number[]; range: number[] } | null;
}
export const BODIES: BodyDef[] = [
  {
    name: 'base',
    parent: null,
    pos: [0, 0, 0],
    quat: [1, 0, 0, 0],
    joint: null,
  },
  {
    name: 'shoulder',
    parent: 'base',
    pos: [0.0388353, 0, 0.0624],
    quat: [0, 0, -1, 0],
    joint: {
      name: 'shoulder_pan',
      axis: [0, 0, 1],
      range: [-1.91986, 1.91986],
    },
  },
  {
    name: 'upper_arm',
    parent: 'shoulder',
    pos: [-0.0303992, -0.0182778, -0.0542],
    quat: [0.5, -0.5, -0.5, -0.5],
    joint: {
      name: 'shoulder_lift',
      axis: [0, 0, 1],
      range: [-1.7453293, 1.7453293],
    },
  },
  {
    name: 'lower_arm',
    parent: 'upper_arm',
    pos: [-0.11257, -0.028, 0],
    quat: [0.7071068, 0, 0, 0.7071068],
    joint: {
      name: 'elbow_flex',
      axis: [0, 0, 1],
      range: [-1.69, 1.69],
    },
  },
  {
    name: 'wrist',
    parent: 'lower_arm',
    pos: [-0.1349, 0.0052, 0],
    quat: [0.7071068, 0, 0, -0.7071068],
    joint: {
      name: 'wrist_flex',
      axis: [0, 0, 1],
      range: [-1.658063, 1.658063],
    },
  },
  {
    name: 'gripper',
    parent: 'wrist',
    pos: [0, -0.0611, 0.0181],
    quat: [0.0172091, -0.0172091, 0.7068973, 0.7068973],
    joint: {
      name: 'wrist_roll',
      axis: [0, 0, 1],
      range: [-2.7438473, 2.8412063],
    },
  },
  {
    name: 'camera_mount',
    parent: 'gripper',
    pos: [0, 0, 0],
    quat: [1, 0, 0, 0],
    joint: null,
  },
  {
    name: 'moving_jaw_so101_v1',
    parent: 'gripper',
    pos: [0.0202, 0.0188, -0.0234],
    quat: [0.7071068, 0.7071068, 0, 0],
    joint: {
      name: 'gripper',
      axis: [0, 0, 1],
      range: [-0.174533, 1.7453292],
    },
  },
];
/** Điểm làm việc (site gripperframe) trong khung body gripper */
export const GRIPPER_SITE = {
  pos: [0.012, -0.000218, -0.098127],
  quat: [0.7071068, 0, 0.7071068, 0],
};
/** Camera cổ tay (wrist_cam) trong khung body camera_mount (trùng khung gripper) */
export const WRIST_CAM = {
  pos: [-0.00296, 0.05436, -0.0531],
  quat: [0.9582797, -0.2857919, -0.001556, 0.004547],
  fovy: 61,
};
/** Hộp va chạm (tâm c, nửa cạnh h, khung body, không xoay), sinh từ lưới gốc: mỗi khâu chia lát theo trục dài nhất */
export const COLLIDERS: { body: string; c: number[]; h: number[] }[] = [
  { body: 'base', c: [0.0142, -0.04624, 0.00635], h: [0.03656, 0.00922, 0.00875] },
  { body: 'base', c: [0.01683, -0.02763, 0.033], h: [0.04781, 0.00914, 0.0354] },
  { body: 'base', c: [0.01103, -0.00924, 0.0336], h: [0.04201, 0.00924, 0.036] },
  { body: 'base', c: [0.01103, 0.00924, 0.0336], h: [0.04201, 0.00924, 0.036] },
  { body: 'base', c: [0.01683, 0.02763, 0.03299], h: [0.04781, 0.00914, 0.03539] },
  { body: 'base', c: [0.0142, 0.04624, 0.00635], h: [0.03656, 0.00922, 0.00875] },
  { body: 'shoulder', c: [-0.0304, -0.00053, -0.05519], h: [0.0124, 0.01925, 0.00921] },
  { body: 'shoulder', c: [-0.03155, 0.0005, -0.03675], h: [0.01905, 0.02687, 0.00922] },
  { body: 'shoulder', c: [-0.01964, 0.00116, -0.01833], h: [0.03096, 0.02754, 0.0092] },
  { body: 'shoulder', c: [-0.0177, 0.00002, -0.00255], h: [0.0299, 0.01921, 0.00645] },
  { body: 'shoulder', c: [-0.0446, 0.00002, 0.01917], h: [0.003, 0.01671, 0.00672] },
  { body: 'shoulder', c: [-0.0177, 0.00002, 0.03797], h: [0.0299, 0.01971, 0.00823] },
  { body: 'upper_arm', c: [-0.11833, -0.0131, 0.0182], h: [0.01184, 0.0251, 0.025] },
  { body: 'upper_arm', c: [-0.09462, -0.0131, 0.0182], h: [0.01184, 0.0251, 0.025] },
  { body: 'upper_arm', c: [-0.07231, 0, 0.0182], h: [0.01047, 0.012, 0.0317] },
  { body: 'upper_arm', c: [-0.05019, 0, 0.0182], h: [0.00488, 0.012, 0.0317] },
  { body: 'upper_arm', c: [-0.0212, 0, 0.02515], h: [0.00532, 0.012, 0.02865] },
  { body: 'upper_arm', c: [0.00095, 0, 0.0182], h: [0.01105, 0.012, 0.0317] },
  { body: 'lower_arm', c: [-0.13248, 0.0052, 0.0183], h: [0.01263, 0.0124, 0.0198] },
  { body: 'lower_arm', c: [-0.1062, 0.00345, 0.02], h: [0.0125, 0.01845, 0.0282] },
  { body: 'lower_arm', c: [-0.07957, 0.00345, 0.018], h: [0.01301, 0.01845, 0.0262] },
  { body: 'lower_arm', c: [-0.05345, 0, 0.0182], h: [0.01308, 0.012, 0.03019] },
  { body: 'lower_arm', c: [-0.03028, 0, 0.0202], h: [0.01009, 0.012, 0.0322] },
  { body: 'lower_arm', c: [-0.00005, 0, 0.0202], h: [0.01205, 0.012, 0.0322] },
  { body: 'wrist', c: [-0.00217, -0.0561, 0.026], h: [0.01783, 0.00973, 0.0273] },
  { body: 'wrist', c: [-0.00228, -0.03664, 0.02215], h: [0.01772, 0.00971, 0.03115] },
  { body: 'wrist', c: [0, -0.01719, 0.02215], h: [0.01507, 0.00971, 0.03115] },
  { body: 'wrist', c: [0, 0.00227, 0.01837], h: [0.012, 0.00972, 0.02737] },
  { body: 'gripper', c: [-0.01398, -0.00022, -0.09443], h: [0.00608, 0.00718, 0.01] },
  { body: 'gripper', c: [-0.01925, -0.0002, -0.07278], h: [0.00765, 0.00865, 0.01047] },
  { body: 'gripper', c: [-0.02425, -0.00022, -0.05171], h: [0.01095, 0.01328, 0.01054] },
  { body: 'gripper', c: [-0.0024, 0, -0.03063], h: [0.0328, 0.024, 0.01053] },
  { body: 'gripper', c: [-0.0024, -0.002, -0.00952], h: [0.0328, 0.026, 0.01053] },
  { body: 'camera_mount', c: [-0.00084, 0.03236, -0.02539], h: [0.02038, 0.00842, 0.00693] },
  { body: 'camera_mount', c: [-0.0009, 0.04889, -0.03322], h: [0.0204, 0.00544, 0.00566] },
  { body: 'camera_mount', c: [-0.00116, 0.07456, -0.04827], h: [0.02043, 0.00589, 0.00487] },
  { body: 'moving_jaw_so101_v1', c: [-0.00531, -0.07281, 0.01889], h: [0.00699, 0.00919, 0.0069] },
  { body: 'moving_jaw_so101_v1', c: [-0.0029, -0.05551, 0.0189], h: [0.0074, 0.00806, 0.00811] },
  { body: 'moving_jaw_so101_v1', c: [-0.00061, -0.03618, 0.0189], h: [0.00769, 0.00901, 0.01038] },
  { body: 'moving_jaw_so101_v1', c: [-0.00056, -0.01755, 0.0189], h: [0.00944, 0.00914, 0.02355] },
  { body: 'moving_jaw_so101_v1', c: [0, 0.0008, 0.0189], h: [0.01, 0.0092, 0.024] },
];
