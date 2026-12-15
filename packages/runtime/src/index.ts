// SPDX-License-Identifier: Apache-2.0
// @faibotic/runtime: vòng điều khiển 30 Hz, máy trạng thái phiên, mutex thiết bị, lớp an toàn.
export { PerformanceClock, VirtualClock, wallTime, type Clock } from './clock.ts';
export type { PerformanceClockOptions, VirtualClockOptions } from './clock.ts';
export { Mutex } from './mutex.ts';
export { RuntimeFailure, failure, isFatalLinkError, toContractError } from './errors.ts';
export {
  TickLoop,
  type LoopWindowStats,
  type ThrottleSignal,
  type TickInfo,
  type TickLoopOptions,
} from './scheduler.ts';
export { SessionMachine, TRANSITIONS, isLoopState } from './session.ts';
export { applyJointMap, compileJointMap, type CompiledJointMap } from './jointmap.ts';
export {
  ControlLoop,
  type CommandSource,
  type ControlLoopOptions,
  type LoopArm,
} from './control.ts';
export { Runtime } from './runtime.ts';
export * from './safety/index.ts';
export { mean, percentile } from './stats.ts';
export { MAX_HELD_RUN, RECORD_EVENT_HZ, RecordController } from './record/controller.ts';
export {
  ActionQueue,
  MAX_IMAGE_BYTES,
  PolicyHost,
  PolicyRollout,
  ROLLOUT_DEFAULTS,
  ROLLOUT_EVENT_HZ,
  cameraPortSource,
  checkCameraReply,
  MAX_IMAGE_AGE_MS,
  MAX_IMAGE_FUTURE_MS,
  checkPolicyLoadRequest,
  checkRolloutSpec,
  rolloutInferTimeoutMs,
  type AcceptResult,
  type CameraPortLike,
  type CameraPortSource,
  type PolicyHandle,
  type PolicyOpenPhase,
  type PolicyOpener,
  type PolicyRolloutRequest,
  type RolloutEmit,
  type RolloutHostApi,
  type RolloutImageRequest,
  type RolloutImageSource,
  type RolloutOptions,
  type RolloutStats,
} from './rollout/index.ts';
export { CAMERA_PROBE_TIMEOUT_MS } from './runtime.ts';
export type {
  ActionSource,
  DatasetMetaBuilder,
  RangeMotors,
  RecordTap,
  RecordTickSample,
  RuntimeDeps,
  RuntimeRecordPort,
  RuntimeEmit,
  RuntimeOptions,
} from './types.ts';
