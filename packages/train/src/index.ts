// SPDX-License-Identifier: Apache-2.0
// @faibotic/train: TrainService (C12) trên HF Jobs. Kịch bản job và bố cục đầu ra: tools/train-job/SPEC.md (C15).
export { TrainError } from './errors.ts';
export {
  BOOTSTRAP_PY,
  JOB_SPEC_VERSION,
  SCRIPTS_MOUNT,
  TRAIN_IMAGE,
  TRAIN_LABEL,
  buildTrainJobBody,
  checkScripts,
  type JobVolume,
  type TrainJobBody,
  type TrainScripts,
} from './job-spec.ts';
export { SseParser, parseLogLine } from './logs.ts';
export { TRAIN_JOB_ENTRY, TRAIN_JOB_FILES } from './manifest.gen.ts';
export {
  TOKEN_EXPIRY_MARGIN_MS,
  checkSpec,
  checkTimeout,
  createTrainService,
  type TrainServiceOptions,
} from './service.ts';
