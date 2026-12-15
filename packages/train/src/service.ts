// SPDX-License-Identifier: Apache-2.0
// `TrainService` (C12) gọi thẳng API HF Jobs từ trình duyệt bằng token của phiên `HubAuth` (C10).
// Token chỉ đi qua `HubAuth.fetch` (header) và `secrets` của job; không ghi vào storage, log hay lỗi.
import {
  TRAIN_JOB_STAGES,
  TRAIN_MAX_TIMEOUT_SECONDS,
  TRAIN_POLICY_TYPES,
  TRAIN_TERMINAL_STAGES,
  type HubAuth,
  type HubSession,
  type TrainCostEstimate,
  type TrainHardware,
  type TrainJob,
  type TrainJobStage,
  type TrainLogLine,
  type TrainLogOptions,
  type TrainService,
  type TrainSpec,
} from '@faibotic/contracts';
import { HUB_URL, HubError } from '@faibotic/hub';
import { TrainError, jobsHttpError, toJobsError } from './errors.ts';
import { TRAIN_LABEL, buildTrainJobBody, checkScripts, type TrainScripts } from './job-spec.ts';
import { SseParser, isJobStartedBanner, parseLogLine } from './logs.ts';

/** Tham số dựng `TrainService`. */
export interface TrainServiceOptions {
  readonly auth: HubAuth;
  /** Repo kịch bản đã phát hành (C15). */
  readonly scripts: TrainScripts;
  /** Gốc API; mặc định `https://huggingface.co`. Test dùng Hub giả. */
  readonly hubUrl?: string;
  /** Image ghim digest; mặc định `TRAIN_IMAGE`. */
  readonly image?: string;
  /** Đồng hồ chung (ms), cùng gốc với `HubSession.expiresAtMs`. */
  readonly now?: () => number;
  /** Chờ giữa hai lần nối lại luồng log (ms); mặc định 2000. */
  readonly logReconnectMs?: number;
  /** Không có sự kiện log mới trong ngần này (ms) thì coi như đã đọc hết phần có sẵn; mặc định 5000. */
  readonly logIdleMs?: number;
  /** Khi `follow`: im lặng quá ngần này (ms) thì nối lại; mặc định 120000 (HF gửi keep-alive mỗi 30 s). */
  readonly logFollowIdleMs?: number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Biên an toàn giữa hạn token OAuth và mốc `timeoutSeconds` của job. */
export const TOKEN_EXPIRY_MARGIN_MS = 5 * 60_000;

const REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
const REVISION = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9_./-]{0,199}$/;
const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;
const STAGES: ReadonlySet<string> = new Set(TRAIN_JOB_STAGES);
const TERMINAL: ReadonlySet<TrainJobStage> = new Set(TRAIN_TERMINAL_STAGES);

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });
}

function isPositiveInt(v: unknown, max: number): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= max;
}

/** Kiểm `timeoutSeconds`: bắt buộc, số nguyên dương, không quá trần. */
export function checkTimeout(timeoutSeconds: unknown): number {
  if (!isPositiveInt(timeoutSeconds, TRAIN_MAX_TIMEOUT_SECONDS)) {
    throw new TrainError(
      'train.timeout_required',
      `timeoutSeconds bắt buộc, số nguyên 1..${TRAIN_MAX_TIMEOUT_SECONDS}`,
      { detail: { max: TRAIN_MAX_TIMEOUT_SECONDS } },
    );
  }
  return timeoutSeconds;
}

function invalid(field: string, why: string): TrainError {
  return new TrainError('train.invalid_spec', `${field}: ${why}`, { detail: { field } });
}

/** Kiểm `TrainSpec` (không gọi mạng). Thứ tự: `timeoutSeconds` trước để lỗi thiếu trần chi phí luôn rõ. */
export function checkSpec(spec: TrainSpec): void {
  checkTimeout((spec as { timeoutSeconds?: unknown }).timeoutSeconds);
  if (!(TRAIN_POLICY_TYPES as readonly string[]).includes(spec.policy))
    throw invalid('policy', 'chỉ hỗ trợ act');
  if (typeof spec.dataset !== 'string' || !REPO.test(spec.dataset))
    throw invalid('dataset', 'dạng <namespace>/<tên>');
  if (
    spec.datasetRevision !== undefined &&
    (typeof spec.datasetRevision !== 'string' || !REVISION.test(spec.datasetRevision))
  )
    throw invalid('datasetRevision', 'revision sai dạng');
  if (typeof spec.outputRepo !== 'string' || !REPO.test(spec.outputRepo))
    throw invalid('outputRepo', 'dạng <namespace>/<tên>');
  if (!isPositiveInt(spec.steps, 10_000_000)) throw invalid('steps', 'số nguyên 1..10000000');
  if (!isPositiveInt(spec.batchSize, 1024)) throw invalid('batchSize', 'số nguyên 1..1024');
  if (
    spec.seed !== undefined &&
    !(Number.isInteger(spec.seed) && spec.seed >= 0 && spec.seed <= 2 ** 31)
  )
    throw invalid('seed', 'số nguyên không âm');
  if (typeof spec.flavor !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(spec.flavor))
    throw invalid('flavor', 'tên phần cứng sai dạng');
}

interface RawJob {
  readonly id?: unknown;
  readonly createdAt?: unknown;
  readonly flavor?: unknown;
  readonly timeoutSeconds?: unknown;
  readonly environment?: unknown;
  readonly labels?: unknown;
  readonly status?: { readonly stage?: unknown; readonly message?: unknown };
  readonly owner?: { readonly name?: unknown };
}

interface RawHardware {
  readonly name?: unknown;
  readonly prettyName?: unknown;
  readonly accelerator?: { readonly model?: unknown } | null;
  readonly unitCostUSD?: unknown;
  readonly unitLabel?: unknown;
}

/** Dựng `TrainService`. */
export function createTrainService(options: TrainServiceOptions): TrainService {
  const { auth } = options;
  const hubUrl = (options.hubUrl ?? HUB_URL).replace(/\/+$/, '');
  const now = options.now ?? (() => performance.timeOrigin + performance.now());
  const sleep = options.sleep ?? defaultSleep;
  const reconnectMs = options.logReconnectMs ?? 2000;
  const idleMs = options.logIdleMs ?? 5000;
  const followIdleMs = options.logFollowIdleMs ?? 120_000;
  checkScripts(options.scripts);
  let hardwareCache: readonly TrainHardware[] | null = null;

  function session(): HubSession {
    const s = auth.session();
    if (s === null || auth.accessToken() === null) {
      throw new HubError('hub.not_signed_in', 'chưa đăng nhập Hugging Face');
    }
    return s;
  }

  const jobsUrl = (ns: string): string => `${hubUrl}/api/jobs/${encodeURIComponent(ns)}`;
  const jobUrl = (ns: string, id: string): string => {
    if (!JOB_ID.test(id)) throw new TrainError('train.job_not_found', 'mã job sai dạng');
    return `${jobsUrl(ns)}/${encodeURIComponent(id)}`;
  };

  async function call(
    url: string,
    what: string,
    init: Omit<RequestInit, 'signal'> & { readonly signal?: AbortSignal | undefined } = {},
    jobScoped = false,
  ): Promise<Response> {
    let res: Response;
    const { signal, ...rest } = init;
    try {
      res = await auth.fetch(url, { ...rest, signal: signal ?? null });
    } catch (e) {
      throw toJobsError(e, what, signal);
    }
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      throw jobsHttpError(res.status, what, jobScoped);
    }
    return res;
  }

  async function readJson(res: Response, what: string): Promise<unknown> {
    try {
      return (await res.json()) as unknown;
    } catch {
      throw new TrainError('train.bad_response', `${what}: thân trả lời không phải JSON`);
    }
  }

  function toJob(raw: unknown, namespace: string): TrainJob {
    const j = (typeof raw === 'object' && raw !== null ? raw : {}) as RawJob;
    const stage = j.status?.stage;
    if (typeof j.id !== 'string' || typeof stage !== 'string' || !STAGES.has(stage)) {
      throw new TrainError('train.bad_response', 'job thiếu id hoặc pha không hợp lệ');
    }
    const env = (
      typeof j.environment === 'object' && j.environment !== null ? j.environment : {}
    ) as Record<string, unknown>;
    const out = env.FAIBOTIC_OUTPUT_REPO;
    const ns = typeof j.owner?.name === 'string' ? j.owner.name : namespace;
    return {
      id: j.id,
      namespace: ns,
      stage: stage as TrainJobStage,
      message: typeof j.status?.message === 'string' ? j.status.message : null,
      flavor: typeof j.flavor === 'string' ? j.flavor : '',
      timeoutSeconds: typeof j.timeoutSeconds === 'number' ? j.timeoutSeconds : null,
      outputRepo: typeof out === 'string' ? out : null,
      createdAt: typeof j.createdAt === 'string' ? j.createdAt : null,
      url: `https://huggingface.co/jobs/${encodeURIComponent(ns)}/${encodeURIComponent(j.id)}`,
    };
  }

  async function hardware(signal?: AbortSignal): Promise<readonly TrainHardware[]> {
    if (hardwareCache !== null) return hardwareCache;
    const res = await call(`${hubUrl}/api/jobs/hardware`, 'jobs/hardware', { signal });
    const raw = await readJson(res, 'jobs/hardware');
    if (!Array.isArray(raw))
      throw new TrainError('train.bad_response', 'jobs/hardware không phải mảng');
    const list: TrainHardware[] = [];
    for (const h of raw as RawHardware[]) {
      if (typeof h.name !== 'string' || typeof h.unitCostUSD !== 'number') continue;
      // Giá theo phút (21/11/2026). Đơn vị khác thì bỏ, không đoán.
      if (h.unitLabel !== undefined && h.unitLabel !== 'minute') continue;
      list.push({
        name: h.name,
        prettyName: typeof h.prettyName === 'string' ? h.prettyName : h.name,
        accelerator: typeof h.accelerator?.model === 'string' ? h.accelerator.model : null,
        costPerMinuteUsd: h.unitCostUSD,
      });
    }
    hardwareCache = list;
    return list;
  }

  async function estimateCost(
    flavor: string,
    timeoutSeconds: number,
    signal?: AbortSignal,
  ): Promise<TrainCostEstimate> {
    checkTimeout(timeoutSeconds);
    const hw = (await hardware(signal)).find((h) => h.name === flavor);
    if (hw === undefined) {
      throw new TrainError('train.unknown_flavor', `không có phần cứng ${flavor}`, {
        detail: { flavor },
      });
    }
    return {
      flavor,
      timeoutSeconds,
      costPerMinuteUsd: hw.costPerMinuteUsd,
      maxCostUsd: (hw.costPerMinuteUsd * timeoutSeconds) / 60,
    };
  }

  async function create(spec: TrainSpec, signal?: AbortSignal): Promise<TrainJob> {
    checkSpec(spec);
    const s = session();
    // Quyền: tạo job, tạo và ghi repo model. Thiếu quyền nào thì báo đúng quyền đó (C10).
    if (s.capabilities.missing.length > 0) {
      throw new HubError('hub.missing_permission', `phiên thiếu quyền ở ${s.namespace}`, {
        detail: { missing: s.capabilities.missing.join(','), namespace: s.namespace },
      });
    }
    const ns = spec.outputRepo.split('/')[0] ?? '';
    if (ns.toLowerCase() !== s.namespace.toLowerCase()) {
      throw new TrainError(
        'train.namespace_mismatch',
        `outputRepo phải thuộc namespace ${s.namespace}`,
        {
          detail: { namespace: s.namespace, mode: s.mode },
        },
      );
    }
    if (
      s.expiresAtMs !== null &&
      s.expiresAtMs < now() + spec.timeoutSeconds * 1000 + TOKEN_EXPIRY_MARGIN_MS
    ) {
      throw new TrainError(
        'train.token_expires_too_soon',
        'token OAuth hết hạn trước khi job tới timeoutSeconds',
        { detail: { minutesLeft: Math.max(0, Math.floor((s.expiresAtMs - now()) / 60_000)) } },
      );
    }
    await estimateCost(spec.flavor, spec.timeoutSeconds, signal);
    const token = auth.accessToken();
    if (token === null) throw new HubError('hub.not_signed_in', 'chưa đăng nhập Hugging Face');
    const body = buildTrainJobBody({
      spec,
      scripts: options.scripts,
      token: token.reveal(),
      ...(options.image !== undefined ? { image: options.image } : {}),
    });
    const res = await call(jobsUrl(s.namespace), 'tạo job', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    return toJob(await readJson(res, 'tạo job'), s.namespace);
  }

  async function status(jobId: string, signal?: AbortSignal): Promise<TrainJob> {
    const s = session();
    const res = await call(jobUrl(s.namespace, jobId), 'trạng thái job', { signal }, true);
    return toJob(await readJson(res, 'trạng thái job'), s.namespace);
  }

  async function list(signal?: AbortSignal): Promise<readonly TrainJob[]> {
    const s = session();
    const res = await call(jobsUrl(s.namespace), 'liệt kê job', { signal });
    const raw = await readJson(res, 'liệt kê job');
    if (!Array.isArray(raw))
      throw new TrainError('train.bad_response', 'liệt kê job không phải mảng');
    const ours = (raw as RawJob[]).filter((j) => {
      const labels = (typeof j.labels === 'object' && j.labels !== null ? j.labels : {}) as Record<
        string,
        unknown
      >;
      return labels.name === TRAIN_LABEL;
    });
    return ours
      .map((j) => toJob(j, s.namespace))
      .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
  }

  async function cancel(jobId: string, signal?: AbortSignal): Promise<void> {
    const job = await status(jobId, signal);
    if (TERMINAL.has(job.stage)) return;
    await call(
      `${jobUrl(job.namespace, jobId)}/cancel`,
      'huỷ job',
      { method: 'POST', signal },
      true,
    );
  }

  /** Đọc một lần luồng SSE; trả số sự kiện đã thấy (kể cả phần bỏ qua). */
  async function readOnce(
    url: string,
    skip: number,
    onLine: (line: TrainLogLine) => void,
    follow: boolean,
    outer: AbortSignal | undefined,
  ): Promise<number> {
    const ctl = new AbortController();
    const onAbort = (): void => ctl.abort();
    outer?.addEventListener('abort', onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => ctl.abort(), follow ? followIdleMs : idleMs);
    };
    const aborted = new Promise<never>((_, reject) => {
      ctl.signal.addEventListener('abort', () => reject(new Error('idle')), { once: true });
    });
    aborted.catch(() => undefined);
    let seen = 0;
    try {
      arm();
      const res = await Promise.race([
        call(
          url,
          'log job',
          { headers: { accept: 'text/event-stream' }, signal: ctl.signal },
          true,
        ),
        aborted,
      ]);
      const reader = res.body?.getReader();
      if (reader === undefined) return 0;
      const parser = new SseParser();
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { done, value } = await Promise.race([reader.read(), aborted]);
          if (done) break;
          arm();
          for (const ev of parser.push(decoder.decode(value, { stream: true }))) {
            seen += 1;
            if (seen <= skip || isJobStartedBanner(ev.data)) continue;
            for (const l of ev.data.split('\n')) onLine(parseLogLine(l, ev.timestamp));
          }
        }
      } finally {
        void reader.cancel().catch(() => undefined);
      }
    } catch (e) {
      // Hết thời gian im lặng hoặc bên gọi huỷ: giữ phần đã đọc. Lỗi HTTP thì ném tiếp.
      if (e instanceof HubError || e instanceof TrainError) {
        if (!(e instanceof HubError && e.code === 'hub.aborted')) throw e;
      }
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onAbort);
    }
    return seen;
  }

  async function logs(
    jobId: string,
    onLine: (line: TrainLogLine) => void,
    opts: TrainLogOptions = {},
  ): Promise<void> {
    const s = session();
    const url = `${jobUrl(s.namespace, jobId)}/logs`;
    const follow = opts.follow === true;
    const aborted = (): boolean => opts.signal?.aborted === true;
    let seen = 0;
    for (;;) {
      if (aborted()) return;
      // Mỗi lần nối lại, Hub phát lại log từ đầu: bỏ qua phần đã giao.
      seen = Math.max(seen, await readOnce(url, seen, onLine, follow, opts.signal));
      if (!follow || aborted()) return;
      const job = await status(jobId, opts.signal);
      if (TERMINAL.has(job.stage)) {
        await readOnce(url, seen, onLine, false, opts.signal);
        return;
      }
      await sleep(reconnectMs, opts.signal);
    }
  }

  return { hardware, estimateCost, create, status, list, logs, cancel };
}
