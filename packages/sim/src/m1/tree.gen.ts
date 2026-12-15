// SPDX-License-Identifier: Apache-2.0
// Sinh tự động bởi tooling/m1-sync.mjs từ web-assets/joints.json của repo faibotic-m1, commit b690e938bd24ad79c2d5386cbcdf179b07ef9239.
// sha256 nguồn 69b611b0a56f4f55c64f19d26bce7fd5c661b73a5e7ff57d33c0eb0bd418b897. Đừng sửa tay: chạy lại lệnh đồng bộ.
// Phạm vi: số theo đúng commit robot đã ghim, không gồm thay đổi chưa commit của repo robot.
// Cây node của m1.glb theo joints.json: node gốc `m1` quay hệ CAD (x trước, y trái, z lên) sang glTF Y-up; node con
// giữ hệ CAD. Node khớp không quay ở tư thế 0: khớp quay đặt quaternion theo trục và góc, lift tịnh tiến dọc trục;
// kẹp (%) quay quanh trục (% / 100 · openRad) khi có openRad, không thì tịnh tiến (% / 100 · travelM). Đơn vị: m, rad, %.

export const M1_TREE_SOURCE = {
  repo: 'faibotic-m1',
  commit: 'b690e938bd24ad79c2d5386cbcdf179b07ef9239',
  file: 'web-assets/joints.json',
  sha256: '69b611b0a56f4f55c64f19d26bce7fd5c661b73a5e7ff57d33c0eb0bd418b897',
  schema: 'faibot-m1-joints/2',
} as const;

/** Một node của `m1.glb`, cha đứng trước con. `placeholder`: node rỗng, CAD chưa có. */
export interface M1NodeGen {
  readonly name: string;
  readonly parent: string | null;
  readonly originRelM: readonly [number, number, number];
  readonly originWorldHomeM: readonly [number, number, number];
  readonly placeholder?: true;
}

export const M1_NODES: readonly M1NodeGen[] = [
  { name: 'm1', parent: null, originRelM: [0, 0, 0], originWorldHomeM: [0, 0, 0] },
  { name: 'base', parent: 'm1', originRelM: [0, 0, 0], originWorldHomeM: [0, 0, 0] },
  {
    name: 'lift',
    parent: 'base',
    originRelM: [0, 0, 0.413696],
    originWorldHomeM: [0, 0, 0.413696],
  },
  {
    name: 'left_pan',
    parent: 'lift',
    originRelM: [0.0599, 0.2375, 0],
    originWorldHomeM: [0.0599, 0.2375, 0.413696],
  },
  {
    name: 'left_shoulder',
    parent: 'left_pan',
    originRelM: [0.05799, 0, 0.14823],
    originWorldHomeM: [0.11789, 0.2375, 0.561926],
  },
  {
    name: 'left_elbow',
    parent: 'left_shoulder',
    originRelM: [0.13491, 0, 0],
    originWorldHomeM: [0.2528, 0.2375, 0.561926],
  },
  {
    name: 'left_wrist_flex',
    parent: 'left_elbow',
    originRelM: [0.19841, 0, -0.00316],
    originWorldHomeM: [0.45121, 0.2375, 0.558766],
  },
  {
    name: 'left_wrist_yaw',
    parent: 'left_wrist_flex',
    originRelM: [0.02813, -0.00381, -0.0013],
    originWorldHomeM: [0.47934, 0.23369, 0.557466],
  },
  {
    name: 'left_wrist_roll',
    parent: 'left_wrist_yaw',
    originRelM: [0.06099, 0, -0.02202],
    originWorldHomeM: [0.54033, 0.23369, 0.535446],
  },
  {
    name: 'left_gripper',
    parent: 'left_wrist_roll',
    originRelM: [0.02161, -0.02021, -0.00203],
    originWorldHomeM: [0.56194, 0.21348, 0.533416],
  },
  {
    name: 'right_pan',
    parent: 'lift',
    originRelM: [0.0599, -0.2375, 0],
    originWorldHomeM: [0.0599, -0.2375, 0.413696],
  },
  {
    name: 'right_shoulder',
    parent: 'right_pan',
    originRelM: [0.05799, 0, 0.14823],
    originWorldHomeM: [0.11789, -0.2375, 0.561926],
  },
  {
    name: 'right_elbow',
    parent: 'right_shoulder',
    originRelM: [0.13491, 0, 0],
    originWorldHomeM: [0.2528, -0.2375, 0.561926],
  },
  {
    name: 'right_wrist_flex',
    parent: 'right_elbow',
    originRelM: [0.19841, 0, -0.00316],
    originWorldHomeM: [0.45121, -0.2375, 0.558766],
  },
  {
    name: 'right_wrist_yaw',
    parent: 'right_wrist_flex',
    originRelM: [0.02813, 0.00381, -0.0013],
    originWorldHomeM: [0.47934, -0.23369, 0.557466],
  },
  {
    name: 'right_wrist_roll',
    parent: 'right_wrist_yaw',
    originRelM: [0.06099, 0, -0.02202],
    originWorldHomeM: [0.54033, -0.23369, 0.535446],
  },
  {
    name: 'right_gripper',
    parent: 'right_wrist_roll',
    originRelM: [0.02161, 0.02021, -0.00203],
    originWorldHomeM: [0.56194, -0.21348, 0.533416],
  },
];

/** Một khớp: node nó lái, kiểu, trục trong hệ node cha, giới hạn mềm. */
export interface M1TreeJointGen {
  readonly name: string;
  readonly node: string;
  readonly type: 'revolute' | 'prismatic';
  readonly axis: readonly [number, number, number];
  readonly unit: 'rad' | 'pct' | 'm';
  readonly limitSoft: readonly [number, number];
  /** Kẹp trượt: hành trình ngón (m) ứng với 100 %. */
  readonly travelM?: number;
  /** Kẹp quay (hàm động quanh trục kẹp): góc (rad) ứng với 100 %. */
  readonly openRad?: number;
}

export const M1_TREE_JOINTS: readonly M1TreeJointGen[] = [
  {
    name: 'lift',
    node: 'lift',
    type: 'prismatic',
    axis: [0, 0, 1],
    unit: 'm',
    limitSoft: [0, 0.45],
  },
  {
    name: 'left_pan',
    node: 'left_pan',
    type: 'revolute',
    axis: [0, 0, 1],
    unit: 'rad',
    limitSoft: [-1.2217304763960306, 1.2217304763960306],
  },
  {
    name: 'left_shoulder',
    node: 'left_shoulder',
    type: 'revolute',
    axis: [0, 1, 0],
    unit: 'rad',
    limitSoft: [-1.3962634015954636, 0.8464846872172498],
  },
  {
    name: 'left_elbow',
    node: 'left_elbow',
    type: 'revolute',
    axis: [0, 1, 0],
    unit: 'rad',
    limitSoft: [-0.17453292519943295, 2.2165681500327987],
  },
  {
    name: 'left_wrist_flex',
    node: 'left_wrist_flex',
    type: 'revolute',
    axis: [0, 1, 0],
    unit: 'rad',
    limitSoft: [-1.3526301702956054, 1.2217304763960306],
  },
  {
    name: 'left_wrist_yaw',
    node: 'left_wrist_yaw',
    type: 'revolute',
    axis: [0, 0, 1],
    unit: 'rad',
    limitSoft: [-1.413716694115407, 1.3962634015954636],
  },
  {
    name: 'left_wrist_roll',
    node: 'left_wrist_roll',
    type: 'revolute',
    axis: [1, 0, 0],
    unit: 'rad',
    limitSoft: [-2.792526803190927, 2.792526803190927],
  },
  {
    name: 'left_gripper',
    node: 'left_gripper',
    type: 'revolute',
    axis: [0, 0, -1],
    unit: 'pct',
    limitSoft: [0, 100],
    openRad: 1.117010721276371,
  },
  {
    name: 'right_pan',
    node: 'right_pan',
    type: 'revolute',
    axis: [0, 0, 1],
    unit: 'rad',
    limitSoft: [-1.2217304763960306, 1.2217304763960306],
  },
  {
    name: 'right_shoulder',
    node: 'right_shoulder',
    type: 'revolute',
    axis: [0, 1, 0],
    unit: 'rad',
    limitSoft: [-1.3962634015954636, 0.8464846872172498],
  },
  {
    name: 'right_elbow',
    node: 'right_elbow',
    type: 'revolute',
    axis: [0, 1, 0],
    unit: 'rad',
    limitSoft: [-0.17453292519943295, 2.2165681500327987],
  },
  {
    name: 'right_wrist_flex',
    node: 'right_wrist_flex',
    type: 'revolute',
    axis: [0, 1, 0],
    unit: 'rad',
    limitSoft: [-1.3526301702956054, 1.2217304763960306],
  },
  {
    name: 'right_wrist_yaw',
    node: 'right_wrist_yaw',
    type: 'revolute',
    axis: [0, 0, 1],
    unit: 'rad',
    limitSoft: [-1.413716694115407, 1.3962634015954636],
  },
  {
    name: 'right_wrist_roll',
    node: 'right_wrist_roll',
    type: 'revolute',
    axis: [1, 0, 0],
    unit: 'rad',
    limitSoft: [-2.792526803190927, 2.792526803190927],
  },
  {
    name: 'right_gripper',
    node: 'right_gripper',
    type: 'revolute',
    axis: [0, 0, 1],
    unit: 'pct',
    limitSoft: [0, 100],
    openRad: 1.117010721276371,
  },
];

/** Tư thế đặt tên (rad, %, m). */
export const M1_TREE_POSES: Readonly<Record<string, Readonly<Record<string, number>>>> = {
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

/** TCP trong hệ node `*_wrist_roll` (m), tay trái (`tcp.local_in_wrist_roll_m`). Tay phải: `M1_TCP_BY_SIDE_M.right`. */
export const M1_TCP_LOCAL_IN_WRIST_ROLL_M: readonly [number, number, number] = [
  0.09382, 0.01013, -0.00016,
];

/**
 * TCP trong hệ node `*_wrist_roll` theo từng tay (`tcp.by_side`, m): lệch khỏi trục cuộn (y, z) quay cùng góc cuộn,
 * tay phải lấy gương y. Dùng bản này cho FK, không dùng `M1_TCP_LOCAL_IN_WRIST_ROLL_M` cho tay phải.
 */
export const M1_TCP_BY_SIDE_M: Readonly<
  Record<'left' | 'right', readonly [number, number, number]>
> = { left: [0.09382, 0.01013, -0.00016], right: [0.09382, -0.01013, -0.00016] };
