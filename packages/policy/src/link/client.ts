// SPDX-License-Identifier: Apache-2.0
// Bộ chuyển `PolicyRuntime` (C11) qua cổng policy (PLAN mục 3.10), chạy ở control.worker: runtime chỉ lập
// trình theo C11 như với policy giả và bridge. `load(signal)` gửi `open`; `signal` huỷ thì gửi `cancel`.
// Hạn chờ do phía này đặt; quá hạn là `policy.timeout` (gửi kèm `cancel`). Không nhập ORT.
import type {
  ActionChunk,
  Observation,
  PolicyLinkFromPolicy,
  PolicyLinkToPolicy,
  PolicyRuntime,
  PolicySelfTest,
  PolicySpec,
} from '../contracts.ts';
import { POLICY_LINK_VERSION } from '../contracts.ts';
import { PolicyError, isAborted } from '../errors.ts';
import type { OpenPhase } from '../worker/open.ts';
import { fromContractError, type PortLike } from './port.ts';

export interface PolicyLinkOptions {
  readonly repo: string;
  /** Mã commit 40 ký tự hex; model đã được main tải vào cache. */
  readonly revision: string;
  readonly selfTest?: {
    readonly warmup?: number;
    readonly runs?: number;
    readonly thresholdMs?: number;
  };
  /** Hạn chờ `open` (ms). Mặc định 60 000. */
  readonly openTimeoutMs?: number;
  /** Hạn chờ `infer` (ms); bỏ trống là không hạn (rollout đặt ở WP-504). */
  readonly inferTimeoutMs?: number;
  /** Hạn chờ `reset`, `dispose` (ms). Mặc định 5 000. */
  readonly controlTimeoutMs?: number;
  /** Chuyển bộ nhớ của state và ảnh bằng transfer (bên gọi mất quyền dùng mảng). Mặc định `true`. */
  readonly transfer?: boolean;
  readonly onPhase?: (phase: OpenPhase) => void;
  /** Ghi đè `PolicyLinkToPolicy.version` (chỉ để thử lệch phiên bản). */
  readonly version?: number;
}

type Ack = Extract<PolicyLinkFromPolicy, { type: 'ack'; ok: true }>;
type Cmd = PolicyLinkToPolicy extends infer T
  ? T extends { seq: number }
    ? Omit<T, 'seq'>
    : never
  : never;

interface Waiter {
  resolve(a: Ack): void;
  reject(e: PolicyError): void;
}

/** `PolicyRuntime` nói chuyện với policy.worker qua `MessagePort`. */
export class PolicyLinkRuntime implements PolicyRuntime {
  readonly kind = 'onnx-web' as const;
  private readonly port: PortLike;
  private readonly opts: PolicyLinkOptions;
  private seq = 0;
  private readonly waiters = new Map<number, Waiter>();
  private loaded: PolicySpec | null = null;
  private lastSelfTest: PolicySelfTest | null = null;
  private loading: Promise<PolicySpec> | null = null;
  private disposed = false;
  private inferring = false;
  private readonly listener = (ev: MessageEvent): void => this.onMessage(ev);

  constructor(port: PortLike, options: PolicyLinkOptions) {
    this.port = port;
    this.opts = options;
    port.addEventListener('message', this.listener);
    port.start?.();
  }

  /** Kết quả tự đo của lần `open` thành công gần nhất. */
  selfTest(): PolicySelfTest | null {
    return this.lastSelfTest;
  }

  private onMessage(ev: MessageEvent): void {
    const m = ev.data as PolicyLinkFromPolicy | null;
    if (typeof m !== 'object' || m === null) return;
    if (m.type === 'phase') {
      this.opts.onPhase?.(m.phase);
      return;
    }
    if (m.type !== 'ack') return;
    const w = this.waiters.get(m.seq);
    if (w === undefined) return;
    this.waiters.delete(m.seq);
    if (m.ok) w.resolve(m);
    else w.reject(fromContractError(m.error));
  }

  private send(
    cmd: Cmd,
    options: { timeoutMs?: number; signal?: AbortSignal; transfer?: Transferable[] } = {},
  ): Promise<Ack> {
    const seq = ++this.seq;
    return new Promise<Ack>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
      };
      const cancel = (): void => {
        this.port.postMessage({ type: 'cancel', seq: ++this.seq, target: seq });
      };
      const onAbort = (): void => {
        if (!this.waiters.has(seq)) return;
        this.waiters.delete(seq);
        cleanup();
        cancel();
        reject(new PolicyError('policy.aborted', 'đã huỷ'));
      };
      this.waiters.set(seq, {
        resolve: (a) => {
          cleanup();
          resolve(a);
        },
        reject: (e) => {
          cleanup();
          reject(e);
        },
      });
      const timeoutMs = options.timeoutMs;
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          if (!this.waiters.has(seq)) return;
          this.waiters.delete(seq);
          cleanup();
          cancel();
          reject(
            new PolicyError('policy.timeout', `${cmd.type} quá ${timeoutMs} ms`, {
              retryable: true,
              // Studio đọc `cmd` để báo đúng việc quá hạn (nạp model hay suy luận).
              detail: { cmd: cmd.type, timeoutMs },
            }),
          );
        }, timeoutMs);
      }
      options.signal?.addEventListener('abort', onAbort, { once: true });
      this.port.postMessage({ ...cmd, seq }, options.transfer ?? []);
    });
  }

  load(signal?: AbortSignal): Promise<PolicySpec> {
    if (this.disposed)
      return Promise.reject(new PolicyError('policy.disposed', 'policy đã giải phóng'));
    if (this.loaded !== null) return Promise.resolve(this.loaded);
    if (isAborted(signal)) return Promise.reject(new PolicyError('policy.aborted', 'đã huỷ'));
    if (this.loading !== null) return this.loading;
    const o = this.opts;
    const p = this.send(
      {
        type: 'open',
        version: o.version ?? POLICY_LINK_VERSION,
        repo: o.repo,
        revision: o.revision,
        ...(o.selfTest === undefined ? {} : { selfTest: o.selfTest }),
      },
      { timeoutMs: o.openTimeoutMs ?? 60_000, ...(signal === undefined ? {} : { signal }) },
    ).then(
      (a) => {
        this.loading = null;
        if (a.spec === undefined)
          throw new PolicyError('policy.load_failed', 'ack của open thiếu spec');
        this.loaded = a.spec;
        this.lastSelfTest = a.selfTest ?? null;
        return a.spec;
      },
      (e: unknown) => {
        this.loading = null;
        throw e;
      },
    );
    this.loading = p;
    return p;
  }

  spec(): PolicySpec | null {
    return this.disposed ? null : this.loaded;
  }

  async infer(observation: Observation, signal?: AbortSignal): Promise<ActionChunk> {
    if (this.disposed) throw new PolicyError('policy.disposed', 'policy đã giải phóng');
    if (this.loaded === null) throw new PolicyError('policy.not_loaded', 'chưa load()');
    if (isAborted(signal)) throw new PolicyError('policy.aborted', 'đã huỷ');
    // Chặn gọi chồng ngay ở đây (C11); worker cũng chặn, phòng khi có nhiều bộ chuyển trên một cổng.
    if (this.inferring) throw new PolicyError('policy.busy', 'đang suy luận');
    const transfer: Transferable[] = [];
    if (this.opts.transfer ?? true) {
      const seen = new Set<ArrayBufferLike>();
      const add = (b: ArrayBufferLike): void => {
        if (b instanceof ArrayBuffer && !seen.has(b)) {
          seen.add(b);
          transfer.push(b);
        }
      };
      add(observation.state.buffer);
      for (const img of Object.values(observation.images)) add(img.data.buffer);
    }
    this.inferring = true;
    const a = await this.send(
      { type: 'infer', observation },
      {
        transfer,
        ...(this.opts.inferTimeoutMs === undefined ? {} : { timeoutMs: this.opts.inferTimeoutMs }),
        ...(signal === undefined ? {} : { signal }),
      },
    ).finally(() => {
      this.inferring = false;
    });
    if (a.chunk === undefined) throw new PolicyError('policy.inference_failed', 'ack thiếu chunk');
    return a.chunk;
  }

  async reset(): Promise<void> {
    if (this.disposed) throw new PolicyError('policy.disposed', 'policy đã giải phóng');
    await this.send({ type: 'reset' }, { timeoutMs: this.opts.controlTimeoutMs ?? 5_000 });
  }

  /**
   * Gỡ bộ chuyển này khỏi cổng mà không gửi `dispose`: policy.worker giữ nguyên, cổng dùng lại được cho một bộ
   * chuyển mới (runtime gọi sau khi `open` lỗi, ví dụ `not_cached`). Lời gọi đang chờ bị huỷ (`policy.aborted`);
   * mọi lời gọi sau ném `policy.disposed`. Gọi nhiều lần không lỗi.
   */
  detach(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const w of this.waiters.values())
      w.reject(new PolicyError('policy.aborted', 'đã gỡ khỏi cổng'));
    this.waiters.clear();
    this.port.removeEventListener('message', this.listener);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    try {
      await this.send({ type: 'dispose' }, { timeoutMs: this.opts.controlTimeoutMs ?? 5_000 });
    } catch {
      // Worker đã chết hoặc không trả lời: phía này vẫn coi là đã giải phóng.
    } finally {
      for (const w of this.waiters.values())
        w.reject(new PolicyError('policy.disposed', 'policy đã giải phóng'));
      this.waiters.clear();
      this.port.removeEventListener('message', this.listener);
    }
  }
}
