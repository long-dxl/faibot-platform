// SPDX-License-Identifier: Apache-2.0
// Trạng thái màn Chạy (WP-505), phần không phụ thuộc hợp đồng C5 rollout: chọn model, đổi nhánh sang mã commit,
// tải `model.policy.json` và `model.onnx` vào Cache Storage ở main (`@faibotic/policy/hub-model`, tiến độ theo
// byte), kiểm chữ ký policy với tay follower và camera đang chạy. Nạp vào runtime và chạy rollout đi qua C5
// rollout (`RuntimeRolloutApi`) ở màn Chạy.
import type { CameraConfig, ContractError, ErrorCode, PolicySpec } from '@faibotic/contracts';
import {
  checkModelRef,
  downloadModelToCache,
  type CacheStorageLike,
  type ModelProgress,
} from '@faibotic/policy/hub-model';
import { toContractError } from '../hub/hub-store.ts';
import { MOTORS } from '../runtime/motors.ts';

/** `fetch` dùng để tải (Platform truyền `HubAuth.fetch`: chỉ gắn token khi URL thuộc Hub). */
export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** Pha của việc chuẩn bị model. */
export type ModelPhase = 'idle' | 'resolving' | 'downloading' | 'ready' | 'error';

export interface ModelState {
  readonly phase: ModelPhase;
  readonly repo: string | null;
  /** Mã commit 40 hex đã ghim. */
  readonly revision: string | null;
  readonly spec: PolicySpec | null;
  readonly progress: ModelProgress | null;
  readonly fromCache: boolean;
  readonly error: ContractError | null;
}

/** Một vấn đề tương thích giữa policy và thiết bị đang nối. */
export interface CompatIssue {
  readonly level: 'error' | 'warning';
  readonly text: string;
}

/** Lỗi có mã của màn Chạy (cùng dạng `ContractError`). */
class RunError extends Error implements ContractError {
  readonly detail: Readonly<Record<string, string | number | boolean>>;
  constructor(
    readonly code: ErrorCode,
    message: string,
    detail: Readonly<Record<string, string | number | boolean>> = {},
  ) {
    super(message);
    this.detail = detail;
  }
}

const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
const BRANCH = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9_./-]{0,199}$/;

/** Tên khớp SO-101 trong chữ ký policy (`<motor>.pos`, như LeRobot 0.6.1). */
export const SO101_POLICY_NAMES: readonly string[] = MOTORS.map((m) => `${m}.pos`);

/**
 * So chữ ký policy với tay follower SO-101, tần số vòng và camera đang chạy. Lỗi chặn chạy; cảnh báo vẫn chạy
 * được (ví dụ ảnh phải resize khác cỡ lúc train, chưa đo sai lệch).
 */
export function checkCompat(
  spec: PolicySpec,
  env: { readonly fps: number; readonly cameras: readonly CameraConfig[] },
): CompatIssue[] {
  const out: CompatIssue[] = [];
  const same = (a: readonly string[]): boolean =>
    a.length === SO101_POLICY_NAMES.length && a.every((n, i) => n === SO101_POLICY_NAMES[i]);
  if (!same(spec.actionNames) || !same(spec.stateNames)) {
    out.push({
      level: 'error',
      text: 'Khớp của policy không khớp tay SO-101 (6 khớp, đúng thứ tự của LeRobot). Chọn model train cho SO-101.',
    });
  }
  if (spec.fps !== env.fps) {
    out.push({
      level: 'error',
      text: `Policy train ở ${spec.fps} fps, vòng điều khiển chạy ${env.fps} fps. Chọn model train cùng tần số.`,
    });
  }
  for (const c of spec.cameras) {
    const have = env.cameras.find((x) => x.name === c.name);
    if (have === undefined) {
      out.push({
        level: 'error',
        text: `Policy cần camera "${c.name}" (${c.width}×${c.height}). Thêm camera đặt đúng tên này ở màn Thiết bị.`,
      });
    } else if (have.width !== c.width || have.height !== c.height) {
      out.push({
        level: 'warning',
        text: `Camera "${c.name}" cho ảnh ${have.width}×${have.height}, policy train với ${c.width}×${c.height}: ảnh sẽ được đổi cỡ, kết quả có thể kém hơn lúc train.`,
      });
    }
  }
  if (spec.policyType !== 'act') {
    out.push({
      level: 'warning',
      text: `Policy loại ${spec.policyType}: trình duyệt chạy ACT; loại khác cần policy-bridge trên máy có GPU.`,
    });
  }
  return out;
}

export interface RunControllerOptions {
  readonly fetch: FetchFn;
  readonly caches: CacheStorageLike;
  readonly hubUrl?: string;
}

/** Điều khiển phần chọn và tải model của màn Chạy. */
export class RunController {
  private state: ModelState = {
    phase: 'idle',
    repo: null,
    revision: null,
    spec: null,
    progress: null,
    fromCache: false,
    error: null,
  };
  private readonly listeners = new Set<() => void>();
  private abort: AbortController | null = null;
  private readonly hubUrl: string;

  constructor(private readonly options: RunControllerOptions) {
    this.hubUrl = (options.hubUrl ?? 'https://huggingface.co').replace(/\/+$/, '');
  }

  readonly subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  readonly getSnapshot = (): ModelState => this.state;

  private set(patch: Partial<ModelState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  /** Nhánh hoặc mã commit → mã commit 40 hex (`GET /api/models/{repo}/revision/{rev}`). */
  private async resolve(repo: string, rev: string, signal: AbortSignal): Promise<string> {
    if (SHA.test(rev)) return rev;
    const url = `${this.hubUrl}/api/models/${repo}/revision/${encodeURIComponent(rev)}`;
    let res: Response;
    try {
      res = await this.options.fetch(url, { signal });
    } catch (e) {
      if (signal.aborted) throw new RunError('policy.aborted', 'đã huỷ');
      throw new RunError('hub.network', e instanceof Error ? e.name : 'lỗi mạng');
    }
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      const code =
        res.status === 401
          ? 'hub.unauthorized'
          : res.status === 404
            ? 'hub.not_found'
            : 'hub.network';
      throw new RunError(code, `revision: HTTP ${res.status}`, { status: res.status });
    }
    const j = (await res.json().catch(() => null)) as { sha?: unknown } | null;
    if (typeof j?.sha !== 'string' || !SHA.test(j.sha)) {
      throw new RunError('policy.load_failed', 'Hub không trả mã commit');
    }
    return j.sha;
  }

  /** Kiểm tên trước khi gọi mạng; trả câu lỗi tiếng Việt hoặc `null`. */
  static checkInput(repo: string, rev: string): string | null {
    if (!REPO.test(repo))
      return 'Tên repo cần dạng <namespace>/<tên>, ví dụ lab-robot/act-gap-khoi.';
    if (!SHA.test(rev) && !BRANCH.test(rev))
      return 'Revision là tên nhánh hoặc mã commit 40 ký tự.';
    return null;
  }

  /** Chọn và tải model; tải lại cùng commit thì lấy từ cache, không gọi mạng. */
  async load(repo: string, rev = 'main'): Promise<boolean> {
    this.cancel();
    const ctl = new AbortController();
    this.abort = ctl;
    this.set({
      phase: 'resolving',
      repo,
      revision: null,
      spec: null,
      progress: null,
      fromCache: false,
      error: null,
    });
    try {
      const revision = await this.resolve(repo, rev, ctl.signal);
      checkModelRef(repo, revision);
      this.set({ phase: 'downloading', revision });
      const r = await downloadModelToCache({
        repo,
        revision,
        caches: this.options.caches,
        fetch: (url, init) => this.options.fetch(url, init),
        hubUrl: this.hubUrl,
        signal: ctl.signal,
        onProgress: (progress) => {
          if (this.abort === ctl) this.set({ progress });
        },
      });
      if (this.abort !== ctl) return false;
      this.set({ phase: 'ready', spec: r.spec, fromCache: r.fromCache });
      return true;
    } catch (e) {
      if (this.abort !== ctl) return false;
      const err = toContractError(e);
      this.set({ phase: err.code === 'policy.aborted' ? 'idle' : 'error', error: err });
      return false;
    } finally {
      if (this.abort === ctl) this.abort = null;
    }
  }

  /** Huỷ việc tải đang chạy. */
  cancel(): void {
    const a = this.abort;
    this.abort = null;
    if (a !== null) {
      a.abort();
      this.set({ phase: 'idle', progress: null });
    }
  }

  clearError(): void {
    this.set({ error: null, phase: this.state.spec !== null ? 'ready' : 'idle' });
  }
}
