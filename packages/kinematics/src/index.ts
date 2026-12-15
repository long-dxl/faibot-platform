// SPDX-License-Identifier: Apache-2.0
// @faibotic/kinematics: động học hình học SO-101 (không có vật lý), không phụ thuộc three hay DOM.
// API công khai (C16): fk, JOINTS, NJ, clampJoint, tcpOf, ikFrame, V3, Q, Pose, so101JointMap và hàm đổi đơn vị.

// ---------- API công khai (C16) ----------
export type { V3, Q, Pose } from './math.ts';
export { JOINTS, NJ, fk } from './fk.ts';
export { tcpOf, type Tcp } from './tcp.ts';
export { clampJoint } from './collide.ts';
export { ikFrame } from './ik.ts';
export {
  SO101_MOTORS,
  GRIPPER_CTRL_RANGE,
  so101JointMap,
  jointToLeRobot,
  jointFromLeRobot,
  toLeRobot,
  fromLeRobot,
  toLeRobotFeatures,
  fromLeRobotFeatures,
  type So101Motor,
  type So101Feature,
  type JointMapEntry,
} from './jointmap.ts';
export { BODIES, COLLIDERS, GRIPPER_SITE, WRIST_CAM, type BodyDef } from './model.gen.ts';
// Lượng giác tất định (port fdlibm): trùng bit trên mọi nền tảng, thay Math.sin/cos/atan/atan2/acos.
export { DMath } from './detmath.ts';

// ---------- Phần dùng chung với cảnh tabletop của @faibotic/sim ----------
// Không phải API ổn định: tên và chữ ký giữ nguyên như mã F012 để cảnh mô phỏng chạy y hệt.
export {
  qmul,
  qconj,
  qrot,
  qaxis,
  add,
  sub,
  scale,
  dot,
  len,
  cross,
  compose,
  inverse,
  wrapPi,
  DEG,
} from './math.ts';
export { BI, LOCAL, GRIPPER_BODY, JAW_BODY, J_GRIP, J_ROLL } from './fk.ts';
export {
  CUBE,
  GRASP_CENTER,
  GRASP_TOL,
  GRIP_ATTACH_PCT,
  pctOf,
  qOfPct,
  HOLD_PCT,
  tipsMinZ,
} from './tcp.ts';
export {
  EX,
  EY,
  EZ,
  obb,
  sat,
  minZ,
  RCOL,
  TABLE_EXEMPT,
  SLOP,
  PUSH_EPS,
  CONTACT,
  FIXED_JAW,
  MOVING_JAW,
  SELF_PAIRS,
  robotBoxes,
  type OBB,
} from './collide.ts';
export {
  IK_MAX_STEP,
  TCP_MAX_JUMP,
  PAN_AXIS,
  analytic,
  bestPitch,
  exactAt,
  ikGoal,
  guardStep,
} from './ik.ts';
