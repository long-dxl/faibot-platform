// SPDX-License-Identifier: Apache-2.0
// Lỗi có mã `hub.*` (C7, C10). Thông điệp chỉ để log; không bao giờ chứa token.
import type { ContractError } from '@faibotic/contracts';
import type { HubErrorCode } from './contracts.ts';

/** Mẫu token HF (`hf_` + chữ số); mọi thông điệp lỗi đi qua `redact` trước khi tạo lỗi. */
const TOKEN_PATTERN = /hf_[A-Za-z0-9]{8,}/g;

/** Che mọi chuỗi giống token HF trong một thông điệp. */
export function redact(text: string): string {
  return text.replace(TOKEN_PATTERN, 'hf_***');
}

/** Lỗi của gói hub; cài `ContractError` để đi qua ranh giới worker. */
export class HubError extends Error implements ContractError {
  readonly code: HubErrorCode;
  readonly retryable: boolean;
  readonly detail: Readonly<Record<string, string | number | boolean>>;

  constructor(
    code: HubErrorCode,
    message: string,
    options: { retryable?: boolean; detail?: Record<string, string | number | boolean> } = {},
  ) {
    super(redact(message));
    this.name = 'HubError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    const detail: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(options.detail ?? {})) {
      detail[k] = typeof v === 'string' ? redact(v) : v;
    }
    this.detail = detail;
  }
}

/** Ánh xạ mã HTTP của Hub sang mã lỗi. `what` mô tả thao tác, dùng cho log. */
export function errorFromStatus(status: number, what: string): HubError {
  const msg = `${what}: HTTP ${status}`;
  const detail = { status };
  if (status === 401) return new HubError('hub.unauthorized', msg, { detail });
  if (status === 402) return new HubError('hub.payment_required', msg, { detail });
  if (status === 403) return new HubError('hub.forbidden_namespace', msg, { detail });
  if (status === 404) return new HubError('hub.not_found', msg, { detail });
  if (status === 429) return new HubError('hub.rate_limited', msg, { retryable: true, detail });
  if (status >= 500) return new HubError('hub.network', msg, { retryable: true, detail });
  return new HubError('hub.network', msg, { retryable: false, detail });
}

/** Lỗi bất kỳ (mạng, thư viện, hủy) → `HubError`. Lỗi của `fetch` (mất mạng) làm lại được. */
export function toHubError(e: unknown, what: string, signal?: AbortSignal): HubError {
  if (e instanceof HubError) return e;
  if (signal?.aborted === true || (e instanceof Error && e.name === 'AbortError')) {
    return new HubError('hub.aborted', `${what}: đã huỷ`);
  }
  const status = statusOf(e);
  if (status !== null) return errorFromStatus(status, what);
  const text = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  return new HubError('hub.network', `${what}: ${text}`, { retryable: true });
}

function statusOf(e: unknown): number | null {
  if (typeof e !== 'object' || e === null) return null;
  const s = (e as { statusCode?: unknown }).statusCode;
  return typeof s === 'number' ? s : null;
}
