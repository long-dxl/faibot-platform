// SPDX-License-Identifier: Apache-2.0
// Faibot M1 v0.5 ảo: bảng 18 servo (ba bus) khai lại theo SDK M1, servo lift, `VirtualM1`, cây node sinh từ `joints.json`.
export {
  VirtualM1,
  type M1Fault,
  type M1FaultHandle,
  type M1PoseName,
  type M1WriteRecord,
  type VirtualM1Options,
} from './virtual-m1.ts';
export { M1LiftServo } from './lift.ts';
export {
  M1_GRIPPER_RAW,
  M1_LIFT_RANGE_M,
  M1_LIFT_RAW_ZERO_M,
  M1_LIFT_SPEED_MAX,
  M1_LIFT_STEPS_PER_M,
  M1_SIM_BUSES,
  M1_SIM_PAIRS,
  M1_SIM_PA_PAIRS,
  M1_SIM_PA_PAIR_SERVOS,
  M1_SIM_SERVOS,
  M1_SIM_WHEELS,
  M1_STEPS_PER_RAD,
  M1_STEPS_PER_REV,
  STS3095_MODEL_NUMBER_SIM,
  STS3215_MODEL_NUMBER,
  m1JointToSteps,
  m1SimPairs,
  m1SimServo,
  m1SimServos,
  m1StepsToJoint,
  type M1SimBus,
  type M1SimServo,
  type M1SimServoRole,
} from './servos.ts';
export {
  M1_NODES,
  M1_TCP_BY_SIDE_M,
  M1_TCP_LOCAL_IN_WRIST_ROLL_M,
  M1_TREE_JOINTS,
  M1_TREE_POSES,
  M1_TREE_SOURCE,
  type M1NodeGen,
  type M1TreeJointGen,
} from './tree.gen.ts';
export { m1NodeFrame, m1TcpFk, type M1Frame, type M1Side, type Vec3 as M1Vec3 } from './fk.ts';
