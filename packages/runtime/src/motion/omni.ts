// SPDX-License-Identifier: Apache-2.0
// Động học đế 3 bánh omni (LeKiwi 0.6.1) dùng chung với plugin `faibot_m1_lite`: một bản duy nhất ở `@faibotic/hal`
// (`hal/src/omni.ts`), runtime nhập lại để lọc đế và plugin đổi lệnh ra bánh cùng một công thức.
export {
  bodyToWheelDegps,
  bodyToWheelRaw,
  degpsToRaw,
  pyRound,
  rawToDegps,
  STEPS_PER_DEG,
  wheelRawToBody,
  wheelSaturationScale,
  type BodyVelocity,
  type OmniGeometry,
} from '@faibotic/hal';
