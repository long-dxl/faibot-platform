// SPDX-License-Identifier: Apache-2.0
// Digital twin SO-101: tay ảo, bộ kit ảo, chuyển động của người cầm.
export {
  VirtualArm,
  STEPS_PER_RAD,
  defaultZero,
  twinCalibration,
  type VirtualArmCalibration,
  type VirtualArmOptions,
} from './virtual-arm.ts';
export { VirtualRig, type VirtualRigOptions } from './rig.ts';
export {
  JOINT_LIMITS,
  centerPose,
  clampPose,
  compileMotion,
  type ArmMotion,
  type CompiledMotion,
} from './motion.ts';
