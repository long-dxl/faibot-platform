// SPDX-License-Identifier: Apache-2.0
// Recorder của recorder.worker (WP-303b): đầu recorder của cổng ghi C5, ghép tick với camera, gọi writer v3.
export {
  RECORDER_STATUS_MS,
  STALE_PERIODS,
  createRecorder,
  type Recorder,
  type RecorderCameraPort,
  type RecorderLinkPort,
  type RecorderOptions,
  type RecorderStore,
} from './recorder.ts';
