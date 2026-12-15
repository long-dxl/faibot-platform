// SPDX-License-Identifier: Apache-2.0
// Lỗi có mã `policy.*` (C7, C11).
import type { ContractError } from '@faibotic/contracts';
import type { PolicyErrorCode } from './contracts.ts';

/** Lỗi của gói policy; cài `ContractError` để đi qua ranh giới worker. */
export class PolicyError extends Error implements ContractError {
  readonly code: PolicyErrorCode;
  readonly retryable: boolean;
  readonly detail: Readonly<Record<string, string | number | boolean>>;

  constructor(
    code: PolicyErrorCode,
    message: string,
    options: { retryable?: boolean; detail?: Record<string, string | number | boolean> } = {},
  ) {
    super(message);
    this.name = 'PolicyError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.detail = { ...(options.detail ?? {}) };
  }
}

/** Signal đã huỷ chưa. Hàm riêng để TypeScript không thu hẹp kiểu qua các lần `await`. */
export function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}
