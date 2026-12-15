// SPDX-License-Identifier: Apache-2.0
// Phần C5 record (PLAN 3.7 mục 1) của `FakeRuntime` (bản giả, chỉ dựng khi `VITE_STUDIO_RUNTIME=fake` và
// trong test): đúng máy trạng thái `closed → ready → recording → saving`, đúng mã lỗi và sự kiện
// `runtime.record` của C5, nhưng không ghi dữ liệu nào: số khung tính theo thời gian, dung lượng là ước lượng.
// Kho giả trong bộ nhớ giữ các dataset đã mở để thử ghi tiếp (`resume`), khôi phục sau crash (`recovery`) và
// lỗi kho đi lên nguyên mã như runtime thật: `dataset.state` (`exists`, `locked`), `dataset.meta_invalid`
// (`resume_mismatch`).
// Runtime thật làm phần này trong `packages/runtime` (WP-209).
import type {
  ContractError,
  DatasetHandle,
  DatasetRecovery,
  EpisodeResult,
  RecordDatasetRequest,
  RecordPhase,
  RecordStatus,
  RuntimeApi,
  StorageStatus,
} from '@faibotic/contracts';
import { RpcError } from './rpc-error.ts';
import type { ControlEmit, ControlEvents, SessionState } from './session.ts';

/** Sáu phương thức record của C5. */
export type RecordApi = Pick<
  RuntimeApi,
  'openDataset' | 'startRecord' | 'stopRecord' | 'discardEpisode' | 'finalizeDataset' | 'getRecord'
>;

/** Đồng hồ và hẹn giờ (thay được trong test). */
export interface RecordTimers {
  now(): number;
  every(ms: number, fn: () => void): () => void;
  after(ms: number, fn: () => void): void;
}

const realTimers: RecordTimers = {
  now: () => performance.timeOrigin + performance.now(),
  every(ms, fn) {
    const id = setInterval(fn, ms);
    return () => clearInterval(id);
  },
  after(ms, fn) {
    setTimeout(fn, ms);
  },
};

/** Còn dưới mức này thì từ chối ghi episode mới bằng `dataset.quota` (cùng ngưỡng `dataset.storage_full`). */
export const MIN_FREE_BYTES = 500 * 1024 * 1024;
/** Ước lượng byte mỗi khung: hai vector 6 float32 cùng cột mặc định của parquet. */
const BYTES_PER_ROW = 160;
/** Ước lượng byte mỗi khung video H.264 cho mỗi điểm ảnh (khoảng 9 KB ở 640×480). */
const BYTES_PER_PIXEL = 0.03;
/** Thời gian lưu giả một episode. */
const SAVE_MS = 400;

const REPO_RE = /^[A-Za-z0-9][\w.-]{0,95}\/[A-Za-z0-9][\w.-]{0,95}$/;

/** Kiểm `repoId` theo dạng `<namespace>/<tên>` của Hub. */
export function validRepoId(repoId: string): boolean {
  return REPO_RE.test(repoId) && !repoId.includes('..') && !repoId.endsWith('.git');
}

/** Danh sách file một dataset LeRobot v3.0 gồm (một chunk, một file mỗi loại). */
export function datasetFiles(cameras: readonly string[]): string[] {
  return [
    'meta/info.json',
    'meta/stats.json',
    'meta/tasks.parquet',
    'meta/episodes/chunk-000/file-000.parquet',
    'data/chunk-000/file-000.parquet',
    ...cameras.map((c) => `videos/observation.images.${c}/chunk-000/file-000.mp4`),
  ];
}

interface OpenDataset {
  readonly req: RecordDatasetRequest;
  episodes: number;
  totalFrames: number;
  bytes: number;
}

/** Dataset trong kho giả: đủ để kiểm `resume` và báo `recovery`. */
export interface FakeStoredDataset {
  readonly fps: number;
  readonly cameras: readonly string[];
  readonly episodes: number;
  readonly totalFrames: number;
  /** Episode đang ghi dở lúc "tab chết"; lần mở kế tiếp loại nó và báo trong `recovery`. */
  readonly lostEpisode?: number | null;
}

interface Episode {
  readonly index: number;
  readonly start: number;
}

async function estimate(): Promise<{ usage: number; quota: number; persisted: boolean }> {
  const s = (globalThis as { navigator?: { storage?: StorageManager } }).navigator?.storage;
  if (!s?.estimate) return { usage: 0, quota: 10 * 1024 ** 3, persisted: false };
  const e = await s.estimate();
  const persisted = s.persisted ? await s.persisted() : false;
  return { usage: e.usage ?? 0, quota: e.quota ?? 0, persisted };
}

/**
 * Máy trạng thái ghi của bản giả. `FakeRuntime` chuyển mọi `runtime.state` của mình qua `onInnerState` (đang
 * ghi thì `teleop` đổi thành `record`; rời teleop thì bỏ episode) và gọi `teleopStarted`, `beforeStop`.
 */
export class FakeRecord implements RecordApi {
  private phase: RecordPhase = 'closed';
  private inner: SessionState = 'idle';
  private teleopFps: number | null = null;
  private ds: OpenDataset | null = null;
  private ep: Episode | null = null;
  private saving: number | null = null;
  private last: EpisodeResult | undefined;
  private error: ContractError | undefined;
  private storage: StorageStatus | null = null;
  private stopBeat: (() => void) | null = null;
  private recovery: DatasetRecovery | undefined;
  /** Kho giả: dataset theo `repoId`, giữ qua các lần mở và đóng. */
  private readonly stored = new Map<string, FakeStoredDataset>();
  /** Dataset đang bị "tab khác" giữ khoá. */
  private readonly locked = new Set<string>();

  constructor(
    private readonly emit: ControlEmit,
    private readonly timers: RecordTimers = realTimers,
    private readonly storageOf: () => Promise<{
      usage: number;
      quota: number;
      persisted: boolean;
    }> = estimate,
  ) {}

  /** Đặt sẵn một dataset trong kho giả (test, e2e bản giả). */
  seedDataset(repoId: string, d: FakeStoredDataset): void {
    this.stored.set(repoId, d);
  }

  /** Giả lập tab khác giữ khoá dataset (`held = false` để nhả). */
  lockDataset(repoId: string, held: boolean): void {
    if (held) this.locked.add(repoId);
    else this.locked.delete(repoId);
  }

  /** Lưu trạng thái dataset đang mở vào kho giả. */
  private store(ds: OpenDataset): void {
    this.stored.set(ds.req.repoId, {
      fps: ds.req.fps,
      cameras: ds.req.cameras.map((c) => c.name),
      episodes: ds.episodes,
      totalFrames: ds.totalFrames,
      lostEpisode: null,
    });
  }

  /** Theo dõi trạng thái phiên của runtime bên trong; trả sự kiện sẽ chuyển tiếp cho UI. */
  onInnerState(p: ControlEvents['runtime.state']): ControlEvents['runtime.state'] {
    this.inner = p.state;
    if (p.state !== 'teleop') this.teleopFps = null;
    if (this.phase !== 'recording') return p;
    if (p.state === 'teleop' && p.error === undefined) return { ...p, state: 'record' };
    // Runtime rời teleop (fault, dừng khẩn, bóp nhịp) giữa lúc ghi: bỏ episode, lý do là lỗi kèm theo.
    const reason: ContractError =
      p.error ??
      (p.state === 'estopping' || p.state === 'estopped'
        ? { code: 'runtime.estop', message: 'dừng khẩn giữa lúc ghi' }
        : { code: 'runtime.invalid_state', message: `runtime rời teleop: ${p.state}` });
    this.drop(reason);
    return p;
  }

  /** Runtime bên trong đã bắt đầu teleop với `fps` này. */
  teleopStarted(fps: number): void {
    this.teleopFps = fps;
  }

  isRecording(): boolean {
    return this.phase === 'recording';
  }

  private status(): RecordStatus {
    const now = this.timers.now();
    const ds = this.ds;
    return {
      phase: this.phase,
      t: now,
      repoId: ds?.req.repoId ?? null,
      episodeIndex: this.ep?.index ?? this.saving,
      frames: this.ep && ds ? this.framesOf(this.ep, now) : 0,
      episodes: ds?.episodes ?? 0,
      totalFrames: ds?.totalFrames ?? 0,
      heldFrames: 0,
      reusedImages: 0,
      encodeQueue: 0,
      imageLagP95Ms: null,
      storage: this.storage,
      ...(this.last ? { lastEpisode: this.last } : {}),
      ...(this.error ? { error: this.error } : {}),
      ...(this.recovery ? { recovery: this.recovery } : {}),
    };
  }

  private framesOf(ep: Episode, now: number): number {
    return Math.max(0, Math.floor(((now - ep.start) * (this.ds?.req.fps ?? 30)) / 1000));
  }

  private bytesPerFrame(): number {
    const cams = this.ds?.req.cameras ?? [];
    return BYTES_PER_ROW + cams.reduce((s, c) => s + c.width * c.height * BYTES_PER_PIXEL, 0);
  }

  private publish(): void {
    this.emit('runtime.record', this.status());
  }

  private async refreshStorage(): Promise<StorageStatus> {
    const e = await this.storageOf();
    this.storage = {
      usageBytes: e.usage + (this.ds?.bytes ?? 0),
      quotaBytes: e.quota,
      persisted: e.persisted,
    };
    return this.storage;
  }

  private setPhase(phase: RecordPhase): void {
    this.phase = phase;
    const busy = phase === 'recording' || phase === 'saving';
    if (busy && this.stopBeat === null) {
      this.stopBeat = this.timers.every(500, () => this.publish());
    } else if (!busy && this.stopBeat !== null) {
      this.stopBeat();
      this.stopBeat = null;
    }
    this.publish();
  }

  private drop(reason: ContractError | undefined): void {
    this.ep = null;
    this.error = reason;
    this.setPhase('ready');
  }

  async openDataset(p: RecordDatasetRequest): Promise<RecordStatus> {
    if (this.inner !== 'idle' && this.inner !== 'teleop') {
      throw new RpcError('runtime.invalid_state', `đang ${this.inner}`);
    }
    if (this.phase !== 'closed') {
      throw new RpcError('runtime.invalid_state', `dataset đang mở (${this.phase})`);
    }
    if (!validRepoId(p.repoId)) {
      throw new RpcError('runtime.invalid_argument', 'repoId phải có dạng namespace/tên', false, {
        field: 'repoId',
      });
    }
    if (!Number.isInteger(p.fps) || p.fps < 1 || p.fps > 120) {
      throw new RpcError('runtime.invalid_argument', 'fps phải là số nguyên 1–120', false, {
        field: 'fps',
      });
    }
    const names = p.cameras.map((c) => c.name);
    if (new Set(names).size !== names.length) {
      throw new RpcError('runtime.invalid_argument', 'trùng tên camera', false, {
        field: 'cameras',
      });
    }
    // Lỗi kho đi lên nguyên mã, trước khi đổi trạng thái nào (như recorder thật).
    if (this.locked.has(p.repoId)) {
      throw new RpcError('dataset.state', 'dataset đang được ghi ở nơi khác', false, {
        reason: 'locked',
      });
    }
    const prev = this.stored.get(p.repoId);
    if (prev !== undefined && prev.episodes > 0 && p.resume !== true) {
      throw new RpcError('dataset.state', 'kho đã có dataset; mở bằng resume để ghi tiếp', false, {
        reason: 'exists',
      });
    }
    if (
      p.resume === true &&
      prev !== undefined &&
      (prev.fps !== p.fps || prev.cameras.join(',') !== names.join(','))
    ) {
      throw new RpcError('dataset.meta_invalid', 'fps hoặc camera khác dataset đã có', false, {
        reason: 'resume_mismatch',
      });
    }
    const lost = prev?.lostEpisode ?? null;
    const episodes = prev?.episodes ?? 0;
    const totalFrames = prev?.totalFrames ?? 0;
    this.recovery =
      prev === undefined
        ? undefined
        : {
            state: lost !== null ? 'recovered' : episodes === 0 ? 'empty' : 'clean',
            episodes,
            frames: totalFrames,
            lostEpisode: lost,
            removed:
              lost === null ? [] : [`data/chunk-000/file-${String(lost).padStart(3, '0')}.parquet`],
          };
    this.ds = { req: p, episodes, totalFrames, bytes: totalFrames * BYTES_PER_ROW };
    this.store(this.ds);
    this.last = undefined;
    this.error = undefined;
    await this.refreshStorage();
    this.setPhase('ready');
    return this.status();
  }

  async startRecord(p: { readonly task: string }): Promise<{ readonly episodeIndex: number }> {
    if (this.phase === 'closed' || this.ds === null) {
      throw new RpcError('runtime.invalid_state', 'chưa mở dataset');
    }
    if (this.phase === 'saving') throw new RpcError('runtime.busy', 'đang lưu episode trước');
    if (this.phase === 'recording') throw new RpcError('runtime.invalid_state', 'đang ghi');
    if (this.inner !== 'teleop') {
      throw new RpcError('runtime.invalid_state', 'chỉ ghi được khi đang teleop');
    }
    if (this.teleopFps !== null && this.teleopFps !== this.ds.req.fps) {
      throw new RpcError('runtime.invalid_argument', 'fps dataset khác fps teleop', false, {
        datasetFps: this.ds.req.fps,
        sessionFps: this.teleopFps,
      });
    }
    if (p.task.trim() === '') {
      throw new RpcError('runtime.invalid_argument', 'task rỗng', false, { field: 'task' });
    }
    const s = await this.refreshStorage();
    if (s.quotaBytes - s.usageBytes < MIN_FREE_BYTES) {
      throw new RpcError('dataset.quota', 'còn dưới 500 MB', false, {
        freeBytes: Math.max(0, s.quotaBytes - s.usageBytes),
      });
    }
    // Có thể đã rời teleop trong lúc đọc dung lượng.
    if (this.inner !== 'teleop' || this.phase !== 'ready') {
      throw new RpcError('runtime.invalid_state', 'phiên đã đổi');
    }
    const index = this.ds.episodes;
    this.ep = { index, start: this.timers.now() };
    this.error = undefined;
    this.setPhase('recording');
    this.emit('runtime.state', { state: 'record' });
    return { episodeIndex: index };
  }

  stopRecord(): Promise<EpisodeResult> {
    const ep = this.ep;
    const ds = this.ds;
    if (this.phase !== 'recording' || ep === null || ds === null) {
      return Promise.reject(new RpcError('runtime.invalid_state', 'không có episode đang ghi'));
    }
    const frames = this.framesOf(ep, this.timers.now());
    this.ep = null;
    this.saving = ep.index;
    this.setPhase('saving');
    if (this.inner === 'teleop') this.emit('runtime.state', { state: 'teleop' });
    return new Promise((resolve) => {
      this.timers.after(SAVE_MS, () => {
        const result: EpisodeResult = { index: ep.index, frames };
        ds.episodes++;
        ds.totalFrames += frames;
        ds.bytes += frames * this.bytesPerFrame();
        this.store(ds);
        this.last = result;
        this.saving = null;
        void this.refreshStorage().finally(() => {
          this.setPhase('ready');
          resolve(result);
        });
      });
    });
  }

  discardEpisode(): Promise<void> {
    if (this.phase !== 'recording') return Promise.resolve();
    this.drop(undefined);
    if (this.inner === 'teleop') this.emit('runtime.state', { state: 'teleop' });
    return Promise.resolve();
  }

  finalizeDataset(): Promise<DatasetHandle> {
    const ds = this.ds;
    if (this.phase === 'saving') {
      return Promise.reject(new RpcError('runtime.busy', 'đang lưu episode'));
    }
    if (this.phase !== 'ready' || ds === null) {
      return Promise.reject(
        new RpcError('runtime.invalid_state', this.phase === 'recording' ? 'đang ghi' : 'chưa mở'),
      );
    }
    const handle: DatasetHandle = {
      repoId: ds.req.repoId,
      totalEpisodes: ds.episodes,
      totalFrames: ds.totalFrames,
      files: datasetFiles(ds.req.cameras.map((c) => c.name)),
    };
    this.store(ds);
    this.ds = null;
    this.last = undefined;
    this.error = undefined;
    this.recovery = undefined;
    this.setPhase('closed');
    return Promise.resolve(handle);
  }

  getRecord(): Promise<RecordStatus> {
    return Promise.resolve(this.status());
  }

  /** `stop()` của runtime lúc đang ghi: chốt episode như `stopRecord`, lưu nền (không chờ). */
  beforeStop(): void {
    if (this.phase === 'recording') void this.stopRecord();
  }
}
