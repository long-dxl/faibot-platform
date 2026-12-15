// SPDX-License-Identifier: Apache-2.0
// Lỗi có mã miền `dataset` (C9) của writer v3.
import type { ContractError, DatasetErrorCode } from '@faibotic/contracts';

/** Lỗi writer; `code` là mã C7/C9 để Studio hiện thông điệp tiếng Việt. */
export class DatasetError extends Error {
  override readonly name = 'DatasetError';
  readonly code: DatasetErrorCode;
  readonly detail?: ContractError['detail'];
  constructor(code: DatasetErrorCode, message: string, detail?: ContractError['detail']) {
    super(message);
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }

  /** Dạng dữ liệu thuần (C7) để gửi qua cổng worker. */
  toContract(): ContractError {
    return {
      code: this.code,
      message: this.message,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
    };
  }
}
