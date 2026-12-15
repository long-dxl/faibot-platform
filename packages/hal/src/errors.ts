// SPDX-License-Identifier: Apache-2.0
// Lỗi có mã `hal.*` (C7) ném ra từ HAL.

/** Lỗi HAL có mã; `detail` cho log và UI (không chứa thông điệp cho người dùng). */
export class HalError extends Error {
  readonly code: `hal.${string}`;
  readonly detail: Readonly<Record<string, number | string>>;
  constructor(
    code: `hal.${string}`,
    message: string,
    detail: Record<string, number | string> = {},
  ) {
    super(message);
    this.name = 'HalError';
    this.code = code;
    this.detail = detail;
  }
}
