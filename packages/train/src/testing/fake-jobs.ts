// SPDX-License-Identifier: Apache-2.0
// API HF Jobs giả cho test và e2e của Studio: phần cứng, tạo, liệt kê, trạng thái, log SSE, huỷ.
// Request không thuộc `/api/jobs` chuyển cho `fallback` (ví dụ `FakeHub.fetch` của `@faibotic/hub/testing`).
// Không gọi mạng thật. Không dùng trong bản phát hành.

/** Hàm `fetch` tối thiểu. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Phần cứng mặc định: giá tra `GET /api/jobs/hardware` ngày 21/11/2026. */
export const FAKE_HARDWARE = [
  {
    name: 'cpu-basic',
    prettyName: 'CPU Basic',
    accelerator: null,
    unitCostUSD: 0.000167,
    unitLabel: 'minute',
  },
  {
    name: 't4-small',
    prettyName: 'Nvidia T4 - small',
    accelerator: { type: 'gpu', model: 'T4', quantity: '1' },
    unitCostUSD: 0.006667,
    unitLabel: 'minute',
  },
  {
    name: 'a10g-small',
    prettyName: 'Nvidia A10G - small',
    accelerator: { type: 'gpu', model: 'A10G', quantity: '1' },
    unitCostUSD: 0.016667,
    unitLabel: 'minute',
  },
] as const;

/** Kết quả khi một token tạo job ở một namespace. */
export type FakeGrant = 'ok' | 402 | 403;

/** Một job trong API giả. */
export interface FakeJob {
  readonly id: string;
  readonly namespace: string;
  /** Thân yêu cầu tạo job, nguyên văn (có `secrets`). */
  readonly body: Record<string, unknown>;
  stage: string;
  message: string | null;
  readonly createdAt: string;
  readonly logs: string[];
}

/** Một dòng log request (không có header, nên không có token). */
export interface FakeJobsRequest {
  readonly method: string;
  readonly path: string;
  readonly authorized: boolean;
}

const TERMINAL = new Set(['COMPLETED', 'CANCELED', 'ERROR', 'DELETED']);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** API Jobs giả. */
export class FakeJobs {
  readonly jobs = new Map<string, FakeJob>();
  readonly requests: FakeJobsRequest[] = [];
  /** Khi đặt, mọi request tới `/api/jobs` (trừ `hardware`) trả mã này. */
  failWith: number | null = null;
  private readonly grants = new Map<string, FakeGrant>();
  private readonly streams = new Set<{ job: FakeJob; push: () => void }>();
  private nextId = 1;
  private clock = Date.parse('2026-11-21T10:00:00Z');

  constructor(
    readonly baseUrl: string,
    private readonly fallback: FetchLike = () => Promise.resolve(json({ error: 'no route' }, 404)),
  ) {}

  /** Token `token` tạo job ở `namespace` thì nhận `grant`; token lạ bị 401, namespace chưa cấp bị 403. */
  grant(token: string, namespace: string, grant: FakeGrant = 'ok'): void {
    this.grants.set(`${token}\u0000${namespace}`, grant);
  }

  /** Thêm dòng log; luồng log đang mở nhận ngay. */
  appendLog(id: string, ...lines: string[]): void {
    const job = this.mustJob(id);
    job.logs.push(...lines);
    for (const s of this.streams) if (s.job === job) s.push();
  }

  /** Đổi pha của job; pha kết thúc thì đóng các luồng log đang mở. */
  setStage(id: string, stage: string, message: string | null = null): void {
    const job = this.mustJob(id);
    job.stage = stage;
    job.message = message;
    for (const s of this.streams) if (s.job === job) s.push();
  }

  private mustJob(id: string): FakeJob {
    const j = this.jobs.get(id);
    if (j === undefined) throw new Error(`không có job ${id}`);
    return j;
  }

  private tokenKnown(token: string): boolean {
    for (const k of this.grants.keys()) if (k.startsWith(`${token}\u0000`)) return true;
    return false;
  }

  private view(j: FakeJob): Record<string, unknown> {
    const { secrets: _secrets, ...rest } = j.body;
    return {
      id: j.id,
      createdAt: j.createdAt,
      ...rest,
      // HF không trả giá trị secret; chỉ trả tên.
      secrets: Object.keys((j.body.secrets as Record<string, unknown> | undefined) ?? {}),
      status: { stage: j.stage, message: j.message },
      owner: { name: j.namespace, type: 'org' },
    };
  }

  /** `fetch` của API giả. */
  readonly fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    if (url.origin !== new URL(this.baseUrl).origin || !url.pathname.startsWith('/api/jobs')) {
      return this.fallback(input, init);
    }
    const method = (init?.method ?? 'GET').toUpperCase();
    const auth = new Headers(init?.headers).get('authorization');
    const token = auth?.startsWith('Bearer ') === true ? auth.slice(7) : null;
    this.requests.push({ method, path: url.pathname, authorized: token !== null });
    if (init?.signal?.aborted === true) throw new DOMException('Aborted', 'AbortError');
    await new Promise((r) => setTimeout(r, 0));

    const parts = url.pathname.split('/').slice(3).map(decodeURIComponent); // sau /api/jobs
    if (parts[0] === 'hardware' && method === 'GET') return json(FAKE_HARDWARE);
    if (this.failWith !== null) return json({ error: 'injected' }, this.failWith);
    if (token === null || !this.tokenKnown(token)) return json({ error: 'Unauthorized' }, 401);
    const ns = parts[0] ?? '';
    const grant = this.grants.get(`${token}\u0000${ns}`);
    if (grant === undefined || grant === 403) return json({ error: 'Forbidden' }, 403);

    if (parts.length === 1 && method === 'POST') {
      if (grant === 402) return json({ error: 'Payment required' }, 402);
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
        string,
        unknown
      >;
      const id = (this.nextId++).toString(16).padStart(24, '0');
      this.clock += 60_000;
      const job: FakeJob = {
        id,
        namespace: ns,
        body,
        stage: 'SCHEDULING',
        message: null,
        createdAt: new Date(this.clock).toISOString(),
        logs: [],
      };
      this.jobs.set(id, job);
      return json(this.view(job));
    }
    if (parts.length === 1 && method === 'GET') {
      return json(
        [...this.jobs.values()].filter((j) => j.namespace === ns).map((j) => this.view(j)),
      );
    }
    const job = this.jobs.get(parts[1] ?? '');
    if (job?.namespace !== ns) return json({ error: 'Job not found' }, 404);
    if (parts.length === 2 && method === 'GET') return json(this.view(job));
    if (parts[2] === 'cancel' && method === 'POST') {
      if (!TERMINAL.has(job.stage)) this.setStage(job.id, 'CANCELED');
      return json({});
    }
    if (parts[2] === 'logs' && method === 'GET')
      return this.logStream(job, init?.signal ?? undefined);
    return json({ error: 'no route' }, 404);
  };

  /** Luồng SSE như HF: phát lại log từ đầu, rồi giữ mở cho tới khi job kết thúc hoặc bên đọc huỷ. */
  private logStream(job: FakeJob, signal: AbortSignal | undefined): Response {
    const enc = new TextEncoder();
    let sent = 0;
    let entry: { job: FakeJob; push: () => void } | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start: (ctl) => {
        const push = (): void => {
          while (sent < job.logs.length) {
            const data = JSON.stringify({
              data: job.logs[sent],
              timestamp: this.createdAtOf(job, sent),
            });
            ctl.enqueue(enc.encode(`data: ${data}\n\n`));
            sent += 1;
          }
          if (TERMINAL.has(job.stage)) {
            if (entry !== null) this.streams.delete(entry);
            ctl.close();
          }
        };
        entry = { job, push };
        this.streams.add(entry);
        ctl.enqueue(enc.encode(': keep-alive\n\n'));
        push();
        signal?.addEventListener('abort', () => {
          if (entry !== null) this.streams.delete(entry);
          try {
            ctl.error(new DOMException('Aborted', 'AbortError'));
          } catch {
            // đã đóng
          }
        });
      },
      cancel: () => {
        if (entry !== null) this.streams.delete(entry);
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }

  private createdAtOf(job: FakeJob, i: number): string {
    return new Date(Date.parse(job.createdAt) + i * 1000).toISOString();
  }
}
