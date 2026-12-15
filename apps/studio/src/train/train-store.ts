// SPDX-License-Identifier: Apache-2.0
// Trạng thái màn Train (WP-405) trên `TrainService` (C12): phần cứng và giá, ước chi phí trần, tạo job, theo dõi
// pha, log và loss, huỷ. Chạy được với API giả (`FakeJobs`) trong test; không giữ token.
import {
  TRAIN_TERMINAL_STAGES,
  type ContractError,
  type TrainCostEstimate,
  type TrainErrorCode,
  type TrainHardware,
  type TrainJob,
  type TrainLogLine,
  type TrainService,
  type TrainSpec,
} from '@faibotic/contracts';
import { toContractError } from '../hub/hub-store.ts';

/** Một điểm loss đọc từ log. */
export interface LossPoint {
  readonly step: number;
  readonly loss: number;
}

/** Job đang xem. */
export interface JobView {
  readonly job: TrainJob;
  /** Tổng số bước khi job do tab này tạo; `null` khi không biết. */
  readonly steps: number | null;
  /** Các dòng log gần nhất (tối đa `maxLines`). */
  readonly lines: readonly TrainLogLine[];
  readonly loss: readonly LossPoint[];
  /** Mã lỗi kịch bản job in ra (`FAIBOTIC_ERROR <mã>`), nếu có. */
  readonly logError: TrainErrorCode | null;
  /** Đang đọc log. */
  readonly following: boolean;
}

export interface TrainState {
  readonly hardware: readonly TrainHardware[] | null;
  readonly jobs: readonly TrainJob[] | null;
  /** Danh sách job: đang đọc, đã có (kể cả rỗng) hay đọc lỗi (lỗi có mã ở `error`). */
  readonly jobsLoad: 'loading' | 'ready' | 'failed';
  readonly current: JobView | null;
  readonly busy: 'create' | 'cancel' | 'select' | null;
  readonly error: ContractError | null;
}

export interface TrainControllerOptions {
  /** Chu kỳ đọc lại pha của job đang xem (ms); mặc định 5000. */
  readonly pollMs?: number;
  /** Số dòng log giữ lại; mặc định 1000. */
  readonly maxLines?: number;
  /** Gọi khi một thao tác lỗi (ví dụ báo kho phiên Hub khi token hết hiệu lực). */
  readonly onError?: (e: ContractError) => void;
}

const TERMINAL: ReadonlySet<string> = new Set(TRAIN_TERMINAL_STAGES);

/** Job đã kết thúc (không còn tính tiền). */
export function isTerminal(job: Pick<TrainJob, 'stage'>): boolean {
  return TERMINAL.has(job.stage);
}

/** Tên repo model mặc định: `<namespace>/act-<tên dataset>`. */
export function defaultOutputRepo(namespace: string, dataset: string): string {
  const name = dataset.split('/')[1] ?? '';
  const clean = name.replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 90);
  return clean === '' ? '' : `${namespace}/act-${clean}`;
}

/** Điều khiển màn Train. Một bản cho một phiên Hub; `dispose` khi đổi phiên. */
export class TrainController {
  private state: TrainState = {
    hardware: null,
    jobs: null,
    jobsLoad: 'loading',
    current: null,
    busy: null,
    error: null,
  };
  private readonly listeners = new Set<() => void>();
  private follow: AbortController | null = null;
  private readonly stepsOf = new Map<string, number>();
  private readonly pollMs: number;
  private readonly maxLines: number;
  private disposed = false;

  constructor(
    private readonly service: TrainService,
    private readonly options: TrainControllerOptions = {},
  ) {
    this.pollMs = options.pollMs ?? 5000;
    this.maxLines = options.maxLines ?? 1000;
  }

  readonly subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  readonly getSnapshot = (): TrainState => this.state;

  private set(patch: Partial<TrainState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  private patchCurrent(id: string, patch: Partial<JobView>): void {
    const c = this.state.current;
    if (c?.job.id !== id) return;
    this.set({ current: { ...c, ...patch } });
  }

  private fail(e: unknown): ContractError {
    const err = toContractError(e);
    this.set({ error: err, busy: null });
    this.options.onError?.(err);
    return err;
  }

  clearError(): void {
    this.set({ error: null });
  }

  /**
   * Đọc danh sách phần cứng và giá, và các job Platform đã tạo trong namespace. Hai việc độc lập: không liệt kê
   * được job (ví dụ 403) thì vẫn có giá để ước chi phí.
   */
  async load(): Promise<void> {
    await Promise.all([
      this.service.hardware().then(
        (hardware) => this.set({ hardware }),
        (e: unknown) => void this.fail(e),
      ),
      this.loadJobs(),
    ]);
  }

  /** Đọc lại danh sách job (sau khi đọc lỗi). */
  async loadJobs(): Promise<void> {
    this.set({ jobsLoad: 'loading' });
    await this.service.list().then(
      (jobs) => this.set({ jobs, jobsLoad: 'ready' }),
      (e: unknown) => {
        this.set({ jobsLoad: 'failed' });
        this.fail(e);
      },
    );
  }

  /** Ước chi phí trần; lỗi thì `null` và ghi lỗi. */
  async estimate(flavor: string, timeoutSeconds: number): Promise<TrainCostEstimate | null> {
    try {
      return await this.service.estimateCost(flavor, timeoutSeconds);
    } catch (e) {
      this.fail(e);
      return null;
    }
  }

  /** Tạo job rồi theo dõi; trả job khi tạo được. */
  async create(spec: TrainSpec): Promise<TrainJob | null> {
    if (this.state.busy !== null) return null;
    this.set({ busy: 'create', error: null });
    let job: TrainJob;
    try {
      job = await this.service.create(spec);
    } catch (e) {
      this.fail(e);
      return null;
    }
    this.stepsOf.set(job.id, spec.steps);
    this.set({
      busy: null,
      jobs: [job, ...(this.state.jobs ?? []).filter((j) => j.id !== job.id)],
    });
    this.watch(job);
    return job;
  }

  /** Xem một job đã có: đọc pha rồi theo dõi log. */
  async select(jobId: string): Promise<void> {
    if (this.state.current?.job.id === jobId) return;
    this.set({ busy: 'select', error: null });
    try {
      const job = await this.service.status(jobId);
      this.set({ busy: null });
      this.watch(job);
    } catch (e) {
      this.fail(e);
    }
  }

  /** Huỷ job đang xem. Job đã kết thúc thì không làm gì. */
  async cancel(): Promise<void> {
    const c = this.state.current;
    if (c === null || isTerminal(c.job) || this.state.busy !== null) return;
    this.set({ busy: 'cancel', error: null });
    try {
      await this.service.cancel(c.job.id);
      const job = await this.service.status(c.job.id);
      this.set({ busy: null });
      this.updateJob(job);
    } catch (e) {
      this.fail(e);
    }
  }

  private updateJob(job: TrainJob): void {
    this.patchCurrent(job.id, { job });
    const jobs = this.state.jobs;
    if (jobs !== null) this.set({ jobs: jobs.map((j) => (j.id === job.id ? job : j)) });
  }

  /** Bỏ job đang xem, dừng đọc log và đọc pha. */
  private stopFollow(): void {
    this.follow?.abort();
    this.follow = null;
  }

  private watch(job: TrainJob): void {
    this.stopFollow();
    const ctl = new AbortController();
    this.follow = ctl;
    this.set({
      current: {
        job,
        steps: this.stepsOf.get(job.id) ?? null,
        lines: [],
        loss: [],
        logError: null,
        following: true,
      },
    });
    const id = job.id;
    let pending: TrainLogLine[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = (): void => {
      timer = undefined;
      const c = this.state.current;
      if (c?.job.id !== id || pending.length === 0) return;
      const lines = [...c.lines, ...pending].slice(-this.maxLines);
      const loss = [...c.loss];
      let logError = c.logError;
      for (const l of pending) {
        if (l.step !== undefined && l.loss !== undefined) loss.push({ step: l.step, loss: l.loss });
        if (l.error !== undefined) logError = l.error;
      }
      pending = [];
      this.patchCurrent(id, { lines, loss, logError });
    };
    const onLine = (l: TrainLogLine): void => {
      pending.push(l);
      timer ??= setTimeout(flush, 100);
    };
    const logs = this.service
      .logs(id, onLine, { follow: true, signal: ctl.signal })
      .catch((e: unknown) => {
        if (!ctl.signal.aborted) this.fail(e);
      })
      .finally(() => {
        clearTimeout(timer);
        flush();
        this.patchCurrent(id, { following: false });
      });
    void this.poll(id, ctl.signal, logs);
  }

  /** Đọc lại pha tới khi job kết thúc hoặc thôi xem. */
  private async poll(id: string, signal: AbortSignal, logs: Promise<void>): Promise<void> {
    let done = false;
    void logs.then(() => (done = true));
    while (!signal.aborted && !this.disposed) {
      await new Promise((r) => setTimeout(r, done ? 0 : this.pollMs));
      if (signal.aborted) return;
      try {
        const job = await this.service.status(id, signal);
        this.updateJob(job);
        if (isTerminal(job)) return;
      } catch (e) {
        if (!signal.aborted) this.fail(e);
        return;
      }
      if (done) return;
    }
  }

  dispose(): void {
    this.stopFollow();
    this.disposed = true;
    this.listeners.clear();
  }
}
