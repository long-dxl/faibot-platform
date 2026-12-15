// SPDX-License-Identifier: Apache-2.0
// Lỗi có mã `policy.*` (C7, C11) của client bridge. Không chứa khoá hay token trong `message` hay `detail`.
import type { ContractError, PolicyErrorCode } from '@faibotic/contracts';

/** Lỗi của `RemotePolicyRuntime`; cài `ContractError` để đi qua ranh giới worker. */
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
