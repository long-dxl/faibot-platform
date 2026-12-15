// SPDX-License-Identifier: Apache-2.0
// Phần `MessagePort` mà cổng policy dùng; `MessagePort` của trình duyệt và của Node đều khớp.
import type { ContractError } from '@faibotic/contracts';
import { PolicyError } from '../errors.ts';
import type { PolicyErrorCode } from '../contracts.ts';

export interface PortLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (ev: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (ev: MessageEvent) => void): void;
  start?(): void;
}

/** Lỗi bất kỳ → `ContractError` đi qua cổng; lỗi không có mã thì dùng `fallback`. */
export function toContractError(e: unknown, fallback: PolicyErrorCode): ContractError {
  if (e instanceof PolicyError) {
    return { code: e.code, message: e.message, retryable: e.retryable, detail: { ...e.detail } };
  }
  return { code: fallback, message: String(e) };
}

/** `ContractError` từ cổng → `PolicyError` cho bên gọi C11. */
export function fromContractError(e: ContractError): PolicyError {
  const code = (
    e.code.startsWith('policy.') ? e.code : 'policy.inference_failed'
  ) as PolicyErrorCode;
  return new PolicyError(code, e.message, {
    ...(e.retryable === undefined ? {} : { retryable: e.retryable }),
    ...(e.detail === undefined ? {} : { detail: { ...e.detail } }),
  });
}
