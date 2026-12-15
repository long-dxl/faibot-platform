// SPDX-License-Identifier: Apache-2.0
// Policy đang nạp trong control.worker (C5 rollout, PLAN 3.12 mục 1): `loadPolicy`, `unloadPolicy`, `getPolicy` và
// sự kiện `runtime.policy`. Runtime không biết cổng policy: điểm ghép control.worker trao một `PolicyOpener` (dựng
// `PolicyLinkRuntime` trên cổng main trao), nên runtime không nhập `@faibotic/policy`. Một cổng chỉ nạp một
// model: `unloadPolicy` giải phóng policy (cổng chết theo), opener bị gỡ tới khi điểm ghép trao opener mới.
// Không phần nào ở đây chạm thiết bị.
import type {
  ContractError,
  PolicyLoadPhase,
  PolicyLoadRequest,
  PolicyRuntime,
  PolicySelfTest,
  PolicySpec,
  PolicyStatus,
  RuntimeRolloutEvents,
} from '@faibotic/contracts';
import { wallTime, type Clock } from '../clock.ts';
import { failure, toContractError } from '../errors.ts';

/** Policy vừa dựng cho một lần nạp. */
export interface PolicyHandle {
  readonly policy: PolicyRuntime;
  /** Kết quả tự đo sau khi nạp (policy.worker); `null` nếu policy không tự đo (policy giả, bridge). */
  selfTest(): PolicySelfTest | null;
  /**
   * Bỏ policy này mà không giải phóng phía bên kia (nạp lỗi: cổng còn dùng lại được). Với `PolicyLinkRuntime`
   * là `detach()`.
   */
  release(): void;
}

/** Pha tiến độ của cổng policy trong lúc nạp. */
export type PolicyOpenPhase = 'session' | 'warmup' | 'self_test';

/** Dựng policy cho một yêu cầu nạp; điểm ghép control.worker cài trên cổng policy. Không IO lúc dựng. */
export type PolicyOpener = (
  req: PolicyLoadRequest,
  onPhase: (phase: PolicyOpenPhase) => void,
) => PolicyHandle;

/** Phát sự kiện rollout (`runtime.policy`, `runtime.rollout`); tách khỏi `RuntimeEmit` để bên dùng cũ không phải đổi. */
export type RolloutEmit = <K extends keyof RuntimeRolloutEvents>(
  event: K,
  payload: RuntimeRolloutEvents[K],
) => void;

const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/;

/** Kiểm yêu cầu nạp; sai thì `runtime.invalid_argument`. Chỉ nhận đúng `repo`, `revision`. */
export function checkPolicyLoadRequest(p: PolicyLoadRequest): void {
  if (typeof p !== 'object' || p === null) {
    throw failure('runtime.invalid_argument', 'thiếu yêu cầu nạp policy');
  }
  if (typeof p.revision !== 'string' || !SHA_RE.test(p.revision)) {
    throw failure('runtime.invalid_argument', 'revision phải là mã commit 40 ký tự hex');
  }
  if (typeof p.repo !== 'string' || !REPO_RE.test(p.repo)) {
    throw failure('runtime.invalid_argument', 'repo phải có dạng <namespace>/<tên>');
  }
}

interface Loaded {
  readonly repo: string;
  readonly revision: string;
  readonly handle: PolicyHandle;
  readonly ctrl: AbortController;
}

/** Giữ policy đang nạp hoặc đã nạp; một thể hiện cho mỗi runtime. */
export class PolicyHost {
  private opener: PolicyOpener | null = null;
  private cur: Loaded | null = null;
  private st: PolicyStatus;

  constructor(
    private readonly clock: Clock,
    private readonly emit: RolloutEmit | undefined,
    /** Kiểm chữ ký sau khi nạp (trần cỡ ảnh, ...); ném thì nạp coi như lỗi. */
    private readonly checkSpec: (spec: PolicySpec) => void,
  ) {
    this.st = { phase: 'empty', t: wallTime(clock), repo: null, revision: null };
  }

  /** Điểm ghép trao opener của cổng policy mới (hoặc `null` để gỡ). */
  attach(opener: PolicyOpener | null): void {
    this.opener = opener;
  }

  status(): PolicyStatus {
    return this.st;
  }

  /** Policy đã `ready`; khác thì `null`. */
  ready(): { readonly policy: PolicyRuntime; readonly spec: PolicySpec } | null {
    const c = this.cur;
    if (c === null || this.st.phase !== 'ready' || this.st.spec === undefined) return null;
    return { policy: c.handle.policy, spec: this.st.spec };
  }

  private set(
    phase: PolicyLoadPhase,
    extra: { spec?: PolicySpec; selfTest?: PolicySelfTest; error?: ContractError } = {},
    ref: PolicyLoadRequest | null = this.cur,
  ): void {
    this.st = {
      phase,
      t: wallTime(this.clock),
      repo: phase === 'empty' ? null : (ref?.repo ?? null),
      revision: phase === 'empty' ? null : (ref?.revision ?? null),
      ...extra,
    };
    this.emit?.('runtime.policy', this.st);
  }

  /** Nạp (bên gọi đã kiểm `idle` và yêu cầu). Xem `RuntimeRolloutApi.loadPolicy`. */
  async load(p: PolicyLoadRequest): Promise<PolicyStatus> {
    const c = this.cur;
    if (c !== null) {
      const same = c.repo === p.repo && c.revision === p.revision;
      if (same && this.st.phase === 'ready') return this.st;
      throw failure(
        'policy.busy',
        this.st.phase === 'ready' ? 'đã nạp model khác; unloadPolicy trước' : 'đang nạp policy',
      );
    }
    const opener = this.opener;
    if (opener === null) throw failure('policy.not_loaded', 'chưa có cổng policy');
    const ctrl = new AbortController();
    let handle: PolicyHandle;
    try {
      handle = opener({ repo: p.repo, revision: p.revision }, (phase) => {
        if (this.cur?.ctrl === ctrl && this.st.phase !== 'ready') this.set(phase);
      });
    } catch (e) {
      throw failure('policy.load_failed', `không dựng được policy: ${toContractError(e).message}`);
    }
    const mine: Loaded = { repo: p.repo, revision: p.revision, handle, ctrl };
    this.cur = mine;
    try {
      const spec = await handle.policy.load(ctrl.signal);
      if (this.cur !== mine) throw failure('policy.aborted', 'đã gỡ policy trong lúc nạp');
      this.checkSpec(spec);
      const selfTest = handle.selfTest();
      this.set('ready', { spec, ...(selfTest === null ? {} : { selfTest }) });
      return this.st;
    } catch (e) {
      const error = toContractError(e);
      if (this.cur === mine) {
        // Nạp lỗi: cổng còn dùng lại được (policy.worker chưa `dispose`), chỉ bỏ bộ chuyển phía này.
        this.cur = null;
        handle.release();
        this.set('failed', { error }, mine);
      }
      throw e;
    }
  }

  /** Gỡ policy, huỷ cả lần nạp đang chạy; cổng chết theo nên gỡ opener. Gọi thừa không lỗi. */
  async unload(): Promise<void> {
    const c = this.cur;
    if (c === null) {
      if (this.st.phase !== 'empty') this.set('empty');
      return;
    }
    this.cur = null;
    this.opener = null;
    c.ctrl.abort();
    await c.handle.policy.dispose().catch(() => undefined);
    this.set('empty');
  }
}
