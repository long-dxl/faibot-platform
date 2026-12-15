// SPDX-License-Identifier: Apache-2.0
// Danh sách mã lỗi Platform phải có thông điệp (TUI.3). Mã của driver và camera lấy thẳng từ contracts,
// nên driver thêm mã mới thì test TUI.3 đỏ cho tới khi có câu tiếng Việt.
import {
  BUS_ERROR_CODES,
  CAMERA_ERROR_CODES,
  HAL_ERROR_CODES,
  RUNTIME_ERROR_CODES,
} from '@faibotic/contracts';

export { BUS_ERROR_CODES, CAMERA_ERROR_CODES, HAL_ERROR_CODES, RUNTIME_ERROR_CODES };
export type {
  BusError as BusErrorCode,
  CameraErrorCode,
  HalError as HalErrorCode,
  RuntimeError as RuntimeErrorCode,
} from '@faibotic/contracts';

/** Mã lỗi Platform tự phát (RPC tới worker) và mã lưu trữ cục bộ (OPFS). */
export const STUDIO_ERROR_CODES = [
  'runtime.worker_failed',
  'runtime.rpc_timeout',
  'runtime.version_mismatch',
  'runtime.unknown_method',
  'runtime.handler_failed',
  'dataset.storage_low',
  'dataset.storage_full',
  'hal.calibration_file',
  'bus.serial_unsupported',
  'runtime.fake_only',
] as const;
export type StudioErrorCode = (typeof STUDIO_ERROR_CODES)[number];
