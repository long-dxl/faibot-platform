// SPDX-License-Identifier: Apache-2.0
// Lỗi `train.*` (C12) và ánh xạ mã HTTP của API Jobs sang `hub.*` (C10). Thông điệp chỉ để log.
import type { ContractError, TrainErrorCode } from '@faibotic/contracts';
import { HubError, redact } from '@faibotic/hub';

/** Lỗi của gói train; cài `ContractError` để đi qua ranh giới worker. */
export class TrainError extends Error implements ContractError {
  readonly code: TrainErrorCode;
  readonly retryable: boolean;
  readonly detail: Readonly<Record<string, string | number | boolean>>;

  constructor(
    code: TrainErrorCode,
    message: string,
    options: { retryable?: boolean; detail?: Record<string, string | number | boolean> } = {},
  ) {
    super(redact(message));
    this.name = 'TrainError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    const detail: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(options.detail ?? {})) {
      detail[k] = typeof v === 'string' ? redact(v) : v;
    }
    this.detail = detail;
  }
}

/**
 * Mã HTTP của API Jobs → lỗi. 401, 402, 403, 429, 5xx dùng mã `hub.*` để Studio hiện cùng thông điệp
 * với các thao tác Hub khác; 404 của một job là `train.job_not_found`.
 */
export function jobsHttpError(status: number, what: string, jobScoped = false): Error {
  const msg = `${what}: HTTP ${status}`;
  const detail = { status, operation: what };
  if (status === 401) return new HubError('hub.unauthorized', msg, { detail });
  if (status === 402) return new HubError('hub.payment_required', msg, { detail });
  if (status === 403) return new HubError('hub.forbidden_namespace', msg, { detail });
  if (status === 404 && jobScoped) return new TrainError('train.job_not_found', msg, { detail });
  if (status === 404) return new HubError('hub.not_found', msg, { detail });
  if (status === 429) return new HubError('hub.rate_limited', msg, { retryable: true, detail });
  if (status >= 500) return new HubError('hub.network', msg, { retryable: true, detail });
  return new TrainError('train.bad_response', msg, { detail });
}

/** Lỗi bất kỳ của `fetch` → lỗi có mã. Huỷ thành `hub.aborted`, mất mạng thành `hub.network`. */
export function toJobsError(e: unknown, what: string, signal?: AbortSignal): Error {
  if (e instanceof TrainError || e instanceof HubError) return e;
  if (signal?.aborted === true || (e instanceof Error && e.name === 'AbortError')) {
    return new HubError('hub.aborted', `${what}: đã huỷ`);
  }
  const text = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  return new HubError('hub.network', `${what}: ${text}`, { retryable: true });
}
