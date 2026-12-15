// SPDX-License-Identifier: Apache-2.0
// Faibot M1 v0.5 bản gọn ảo (`faibot_m1_lite`): robot ảo theo file cấu hình servo, servo nhiều vòng (bánh, lift),
// động học đế omni và tích phân tư thế, số của cấu hình test (đế, lift).
export {
  VirtualM1Lite,
  M1_LITE_SIM_BASE,
  M1_LITE_SIM_JOINT_STOPS_DEG,
  M1_LITE_SIM_LIFT_CAPS,
  M1_LITE_SIM_LIFT_CONTROL,
  M1_LITE_SIM_LIFT_PARAMS,
  type M1LiteFaultHandle,
  type M1LiteSimFault,
  type M1LiteSimLiftParams,
  type M1LiteSimMotion,
  type VirtualM1LiteOptions,
} from './virtual-m1lite.ts';
export {
  integratePose,
  OmniBase,
  M1_LITE_SIM_STEPS_PER_DEG,
  type M1LiteBasePose,
  type M1LiteBodyVelocity,
  type M1LiteSimBaseGeometry,
} from './base.ts';
export {
  m1LiteSimServos,
  parseM1LiteSimLayout,
  M1_LITE_SIM_ARM_JOINTS,
  M1_LITE_SIM_LAYOUT_SAMPLES,
  M1_LITE_SIM_LIFT,
  M1_LITE_SIM_MODEL_NUMBERS,
  M1_LITE_SIM_WHEELS,
  type M1LiteSimLayout,
  type M1LiteSimLayoutName,
  type M1LiteSimRole,
  type M1LiteSimServo,
  type M1LiteSimServoRef,
} from './layout.ts';
export {
  MultiTurnServo,
  M1_LITE_SIM_ACCEL_UNIT,
  M1_LITE_SIM_MAX_SPEED,
  M1_LITE_SIM_OVERLOAD_MS,
  type MultiTurnServoOptions,
} from './servos.ts';
