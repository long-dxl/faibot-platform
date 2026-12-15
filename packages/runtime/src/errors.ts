// SPDX-License-Identifier: Apache-2.0
// Lỗi của runtime: luôn mang `ContractError` (C7) để lớp RPC (C6) gửi nguyên mã sang UI.
import type { ContractError, ErrorCode } from '@faibotic/contracts';

/** Lỗi có mã; `error` là phần đi qua ranh giới worker. */
export class RuntimeFailure extends Error {
  readonly error: ContractError;
  constructor(error: ContractError) {
    super(error.message);
    this.name = 'RuntimeFailure';
    this.error = error;
  }
  get code(): ErrorCode {
    return this.error.code;
  }
}

/** Tạo lỗi có mã. */
export function failure(
  code: ErrorCode,
  message: string,
  detail?: Readonly<Record<string, string | number | boolean>>,
): RuntimeFailure {
  return new RuntimeFailure(detail ? { code, message, detail } : { code, message });
}

const CODE_RE = /^(bus|hal|runtime|camera|dataset|hub|train|policy)\.[a-z0-9_]+$/;

/**
 * Đổi một lỗi bất kỳ sang `ContractError`. Lỗi có `code` hợp lệ (driver, transport, HAL) giữ nguyên mã;
 * lỗi không mã thành `runtime.internal` với thông điệp chung (không đưa message gốc ra UI).
 */
export function toContractError(e: unknown): ContractError {
  if (e instanceof RuntimeFailure) return e.error;
  if (typeof e === 'object' && e !== null) {
    const o = e as { code?: unknown; message?: unknown; error?: unknown; detail?: unknown };
    if (typeof o.code === 'string' && CODE_RE.test(o.code)) {
      const base: ContractError = {
        code: o.code as ErrorCode,
        message: typeof o.message === 'string' ? o.message : o.code,
      };
      const detail = plainDetail(o.detail);
      return detail ? { ...base, detail } : base;
    }
  }
  return { code: 'runtime.internal', message: 'lỗi ngoài dự kiến trong control.worker' };
}

/**
 * `detail` của lỗi driver/HAL (ví dụ `motor`, `motors`, `id`) nếu là bản ghi không rỗng chỉ gồm chuỗi, số,
 * boolean (đi qua postMessage được); khác thì bỏ.
 */
function plainDetail(d: unknown): Readonly<Record<string, string | number | boolean>> | null {
  if (typeof d !== 'object' || d === null || Array.isArray(d)) return null;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(d)) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Mã lỗi cho biết thiết bị đã mất (rút USB, cổng đóng): không thử lại trong vòng lặp. */
export function isFatalLinkError(e: ContractError): boolean {
  return e.code === 'bus.disconnected' || e.code === 'bus.port_closed';
}
