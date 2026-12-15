// SPDX-License-Identifier: Apache-2.0
import type { ContractError, ErrorCode } from '@faibotic/contracts';

type Detail = Readonly<Record<string, string | number | boolean>>;

/** Lỗi có mã theo C7, dùng được với `throw` và `Promise.reject`. */
export class RpcError extends Error implements ContractError {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly detail?: Detail;

  constructor(code: ErrorCode, message: string, retryable = false, detail?: Detail) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.retryable = retryable;
    if (detail !== undefined) this.detail = detail;
  }

  /** Đọc lại lỗi đã đi qua postMessage (mất prototype). */
  static from(e: ContractError): RpcError {
    return new RpcError(e.code, e.message, e.retryable ?? false, e.detail);
  }
}

const CODE_RE = /^(bus|hal|runtime|camera|dataset|hub|train|policy)\.[a-z0-9_]+$/;

function isContractError(o: unknown): o is ContractError {
  if (typeof o !== 'object' || o === null) return false;
  const c = (o as { code?: unknown }).code;
  return typeof c === 'string' && CODE_RE.test(c);
}

/**
 * Đổi lỗi bất kỳ thành `ContractError` để gửi qua ranh giới worker. Lỗi có mã C7 của runtime thật giữ nguyên
 * mã và `detail`: `RuntimeFailure` (mang `error`), `BusError`, `TransportError`, lỗi HAL (mang `code`).
 */
export function toContractError(e: unknown): ContractError {
  if (e instanceof RpcError) {
    const base = { code: e.code, message: e.message, retryable: e.retryable };
    return e.detail ? { ...base, detail: e.detail } : base;
  }
  const inner = typeof e === 'object' && e !== null ? (e as { error?: unknown }).error : undefined;
  const src = isContractError(inner) ? inner : isContractError(e) ? e : null;
  if (src !== null) {
    const message = typeof src.message === 'string' ? src.message : src.code;
    const detail = (src as { detail?: unknown }).detail;
    const base: ContractError = {
      code: src.code,
      message,
      retryable: src.retryable === true,
    };
    return typeof detail === 'object' && detail !== null
      ? { ...base, detail: detail as Detail }
      : base;
  }
  const message = e instanceof Error ? e.message : String(e);
  return { code: 'runtime.handler_failed', message, retryable: false };
}
