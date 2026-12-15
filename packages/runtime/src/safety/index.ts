// SPDX-License-Identifier: Apache-2.0
// Lớp an toàn: kẹp biên, giới hạn bước mỗi tick, watchdog, dừng khẩn.
export {
  boundsFromCalibration,
  motorOf,
  posKey,
  type BoundsMap,
  type JointBounds,
} from './bounds.ts';
export {
  DEFAULT_MAX_RELATIVE_TARGET,
  DEFAULT_SAFETY,
  PRESENT_WINDOW_STEPS,
  SafetyFilter,
  validateSafetyConfig,
  type SafetyResult,
} from './filter.ts';
export { Watchdog } from './watchdog.ts';
export {
  emergencyStop,
  type EstopArmReport,
  type EstopOptions,
  type EstopResult,
  type EstopTarget,
} from './estop.ts';
export {
  ENTRY_LIMIT_C,
  ENTRY_WARN_C,
  SERVO_CLEAR_READS,
  SERVO_STATUS_CODES,
  SERVO_TRIP_CODES,
  SERVO_TRIP_MIN_READS,
  SERVO_TRIP_MS,
  SERVO_WARN_READS,
  ServoMonitor,
  checkEntryTemperatures,
  type EntryCheck,
  type ServoObservation,
  type ServoTrip,
} from './servo.ts';
