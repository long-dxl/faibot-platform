// SPDX-License-Identifier: Apache-2.0
// Đọc log job: tách sự kiện SSE của `/api/jobs/{ns}/{id}/logs` (`data: {"data": "...", "timestamp": "..."}`)
// và đọc số liệu từ từng dòng (bước, loss của `lerobot-train`; `FAIBOTIC_ERROR <mã>` của kịch bản job).
import { TRAIN_ERROR_CODES, type TrainErrorCode, type TrainLogLine } from '@faibotic/contracts';
import { redact } from '@faibotic/hub';

const METRIC = /\bstep:(\d+(?:\.\d+)?)([KMBTQ]?)\b.*?\bloss:(-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)/;
const SUFFIX: Readonly<Record<string, number>> = {
  '': 1,
  K: 1e3,
  M: 1e6,
  B: 1e9,
  T: 1e12,
  Q: 1e15,
};
const ERROR = /^FAIBOTIC_ERROR (train\.[a-z_]+)\b/;
const KNOWN: ReadonlySet<string> = new Set(TRAIN_ERROR_CODES);

/** Dòng log → `TrainLogLine`. Dòng luôn đi qua `redact` trước khi ra khỏi gói. */
export function parseLogLine(raw: string, timestamp: string | null): TrainLogLine {
  const text = redact(raw);
  const m = METRIC.exec(text);
  const e = ERROR.exec(text);
  const error = e !== null && KNOWN.has(e[1] ?? '') ? (e[1] as TrainErrorCode) : undefined;
  return {
    text,
    timestamp,
    ...(m !== null
      ? {
          step: Math.round(Number(m[1]) * (SUFFIX[m[2] ?? ''] ?? 1)),
          loss: Number(m[3]),
        }
      : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

/** Một sự kiện log đã tách. */
export interface LogEvent {
  readonly data: string;
  readonly timestamp: string | null;
}

/** Tách SSE theo từng khối; giữ phần dở dang để ghép với khối sau. Bỏ chú thích `: keep-alive`. */
export class SseParser {
  private buf = '';

  push(chunk: string): LogEvent[] {
    this.buf += chunk.replace(/\r\n?/g, '\n');
    const out: LogEvent[] = [];
    let i: number;
    while ((i = this.buf.indexOf('\n\n')) >= 0) {
      const block = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 2);
      const data = block
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).replace(/^ /, ''))
        .join('\n');
      if (data === '') continue;
      out.push(decodeEvent(data));
    }
    return out;
  }
}

function decodeEvent(data: string): LogEvent {
  try {
    const v = JSON.parse(data) as unknown;
    if (typeof v === 'object' && v !== null && typeof (v as { data?: unknown }).data === 'string') {
      const ts = (v as { timestamp?: unknown }).timestamp;
      return { data: (v as { data: string }).data, timestamp: typeof ts === 'string' ? ts : null };
    }
  } catch {
    // không phải JSON: lấy nguyên văn
  }
  return { data, timestamp: null };
}

/** Dòng hệ thống HF chèn đầu log; `huggingface_hub` cũng bỏ dòng này. */
export function isJobStartedBanner(data: string): boolean {
  return data.startsWith('===== Job started');
}
