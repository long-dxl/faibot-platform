// SPDX-License-Identifier: Apache-2.0
// Phía runtime của cổng ghi (C5 record, PLAN 3.7 điểm 1): giữ pha ghi, gửi lệnh có `seq` và chờ `ack`,
// gửi mốc `tick` và `sample` mỗi tick lúc `record`, theo dõi nhịp sống của recorder, phát `runtime.record`.
// Không biết camera, không nhập `lerobot-compat`; máy trạng thái phiên vẫn ở `Runtime`.
import {
  RECORD_HELD,
  RECORD_LINK_VERSION,
  type ContractError,
  type DatasetHandle,
  type DatasetMeta,
  type DatasetRecovery,
  type EpisodeResult,
  type RecordLinkFromRecorder,
  type RecordLinkToRecorder,
  type RecorderStatus,
  type RecordPhase,
  type RecordStatus,
} from '@faibotic/contracts';
import type { Clock } from '../clock.ts';
import { RuntimeFailure, failure } from '../errors.ts';
import type { RecordTickSample, RuntimeEmit, RuntimeRecordPort } from '../types.ts';

/** Số tick liền có `held` tối đa còn giữ episode (PLAN 3.7: quá 3 thì bỏ bằng `dataset.realtime`, `gap`). */
export const MAX_HELD_RUN = 3;
/** Tần số tối đa của `runtime.record` lúc `recording`/`saving` (Hz). */
export const RECORD_EVENT_HZ = 2;

type Cmd = Extract<RecordLinkToRecorder, { seq: number }>;
type Ack = Extract<RecordLinkFromRecorder, { type: 'ack' }>;
/** Lệnh có `seq`, trước khi gán `seq` (phân phối `Omit` trên từng nhánh của union). */
type CmdBody = Cmd extends infer C ? (C extends Cmd ? Omit<C, 'seq'> : never) : never;

interface Pending {
  readonly seq: number;
  readonly resolve: (a: Extract<Ack, { ok: true }>) => void;
  readonly reject: (e: RuntimeFailure) => void;
}

export interface RecordControllerOptions {
  readonly clock: Clock;
  readonly port: RuntimeRecordPort | undefined;
  readonly emit: RuntimeEmit;
  readonly openTimeoutMs: number;
  readonly silenceMs: number;
  /**
   * Episode đang mở bị bỏ không do runtime chủ động (recorder `abort`, recorder im). Runtime gỡ nơi nhận khỏi
   * vòng lặp và đưa phiên về `teleop` kèm lỗi. Gọi đồng bộ.
   */
  readonly onLost: (e: ContractError) => void;
}

const unavailable = (message: string): ContractError => ({
  code: 'runtime.recorder_unavailable',
  message,
  retryable: true,
});

/** Một phiên ghi dataset ở phía runtime. */
export class RecordController {
  private readonly o: RecordControllerOptions;
  private phaseValue: RecordPhase = 'closed';
  private repoId: string | null = null;
  private fpsValue: number | null = null;
  private stateNames: readonly string[] = [];
  private actionNames: readonly string[] = [];
  private seq = 0;
  private readonly pending = new Map<number, Pending>();
  private lastHeard = -Infinity;
  private watching = false;
  private recorder: RecorderStatus | null = null;
  private lastEmit = -Infinity;
  // episode đang mở
  private episodeIndex: number | null = null;
  private nextIndex = 0;
  private frames = 0;
  private heldFrames = 0;
  private heldRun = 0;
  /** Mẫu đã gửi gần nhất của episode, theo tên (nguồn dự phòng khi tick thiếu số đọc). */
  private lastStateByName: Record<string, number> | null = null;
  private lastActionByName: Record<string, number> | null = null;
  /** Tick đã gửi mốc đầu tick mà chưa có mẫu; mẫu của tick khác (nơi nhận gắn giữa tick) bị bỏ qua. */
  private openTick: number | null = null;
  private episodes = 0;
  private totalFrames = 0;
  private lastEpisode: EpisodeResult | undefined;
  private lastError: ContractError | undefined;
  /** Kết quả khôi phục kho lúc `open` (recorder gửi trong `ack.dataset`); mất khi dataset đóng. */
  private recovery: DatasetRecovery | undefined;

  constructor(o: RecordControllerOptions) {
    this.o = o;
    if (o.port) o.port.onmessage = (ev) => this.receive(ev.data);
  }

  get phase(): RecordPhase {
    return this.phaseValue;
  }

  get fps(): number | null {
    return this.fpsValue;
  }

  /** Trạng thái gửi UI (C5 `RecordStatus`). */
  status(): RecordStatus {
    const r = this.recorder;
    const out: RecordStatus = {
      phase: this.phaseValue,
      t: this.o.clock.timeOrigin + this.o.clock.now(),
      repoId: this.repoId,
      episodeIndex: this.episodeIndex,
      frames: this.frames,
      episodes: Math.max(this.episodes, r?.episodes ?? 0),
      totalFrames: Math.max(this.totalFrames, r?.totalFrames ?? 0),
      heldFrames: this.heldFrames,
      reusedImages: r?.reusedImages ?? 0,
      encodeQueue: r?.encodeQueue ?? 0,
      imageLagP95Ms: r?.imageLagP95Ms ?? null,
      storage: r?.storage ?? null,
      ...(this.lastEpisode ? { lastEpisode: this.lastEpisode } : {}),
      ...(this.lastError ? { error: this.lastError } : {}),
      ...(this.recovery ? { recovery: this.recovery } : {}),
    };
    return out;
  }

  /** Phát `runtime.record`: `force` khi đổi pha hoặc bỏ episode; còn lại tối đa 2 Hz lúc ghi hoặc lưu. */
  private emit(force: boolean): void {
    const now = this.o.clock.now();
    if (!force) {
      if (this.phaseValue !== 'recording' && this.phaseValue !== 'saving') return;
      if (now - this.lastEmit < 1000 / RECORD_EVENT_HZ) return;
    }
    this.lastEmit = now;
    this.o.emit('runtime.record', this.status());
  }

  private setPhase(p: RecordPhase): void {
    if (this.phaseValue === p) return;
    this.phaseValue = p;
    this.emit(true);
  }

  // ---------- cổng ----------

  private post(m: RecordLinkToRecorder, transfer?: Transferable[]): void {
    const port = this.o.port;
    if (!port) return;
    try {
      if (transfer) port.postMessage(m, transfer);
      else port.postMessage(m);
    } catch {
      // cổng đã đóng: nhịp sống sẽ báo `runtime.recorder_unavailable`
    }
  }

  /** Gửi lệnh có `seq`, chờ `ack`. `timeoutMs`: hạn cứng; không có thì chỉ hạn im lặng. */
  private request(body: CmdBody, timeoutMs?: number): Promise<Extract<Ack, { ok: true }>> {
    const seq = ++this.seq;
    const p = new Promise<Extract<Ack, { ok: true }>>((resolve, reject) => {
      this.pending.set(seq, { seq, resolve, reject });
    });
    this.post({ ...body, seq });
    if (timeoutMs !== undefined) {
      const clock = this.o.clock;
      void clock.sleepUntil(clock.now() + timeoutMs).then(() => {
        const w = this.pending.get(seq);
        if (!w) return;
        this.pending.delete(seq);
        w.reject(
          new RuntimeFailure(
            unavailable(`recorder không xác nhận ${body.type} sau ${timeoutMs} ms`),
          ),
        );
      });
    } else {
      // Hạn im lặng tính từ lúc gửi lệnh (recorder gửi `status` ≥ 2 Hz khi dataset đang mở).
      this.lastHeard = Math.max(this.lastHeard, this.o.clock.now());
      this.watch();
    }
    return p;
  }

  private receive(m: RecordLinkFromRecorder): void {
    this.lastHeard = this.o.clock.now();
    switch (m.type) {
      case 'ack': {
        const w = this.pending.get(m.seq);
        if (!w) return;
        this.pending.delete(m.seq);
        if (m.ok) w.resolve(m);
        else w.reject(new RuntimeFailure(m.error));
        return;
      }
      case 'status':
        this.recorder = m.status;
        this.emit(false);
        return;
      case 'abort':
        if (this.phaseValue !== 'recording') return;
        this.closeEpisode(m.error);
        this.o.onLost(m.error);
        return;
    }
  }

  /**
   * Theo dõi nhịp sống khi đang ghi hoặc đang chờ `ack` không có hạn cứng. Im quá `silenceMs`: mọi lệnh đang
   * chờ bị từ chối, episode đang mở bị bỏ, pha về `closed` (phải `openDataset` lại).
   */
  private watch(): void {
    if (this.watching) return;
    this.watching = true;
    const clock = this.o.clock;
    const step = Math.max(10, this.o.silenceMs / 4);
    const loop = async (): Promise<void> => {
      while (this.phaseValue === 'recording' || this.pending.size > 0) {
        await clock.sleepUntil(clock.now() + step);
        if (clock.now() - this.lastHeard > this.o.silenceMs) {
          this.recorderLost(unavailable(`recorder im quá ${this.o.silenceMs} ms`));
          break;
        }
      }
      this.watching = false;
    };
    void loop();
  }

  private recorderLost(e: ContractError): void {
    const wasRecording = this.phaseValue === 'recording';
    for (const w of this.pending.values()) w.reject(new RuntimeFailure(e));
    this.pending.clear();
    this.lastError = e;
    this.episodeIndex = null;
    this.resetEpisode();
    this.repoId = null;
    this.fpsValue = null;
    this.recovery = undefined;
    this.setPhase('closed');
    if (wasRecording) this.o.onLost(e);
  }

  private resetEpisode(): void {
    this.frames = 0;
    this.heldFrames = 0;
    this.heldRun = 0;
    this.lastStateByName = null;
    this.lastActionByName = null;
    this.openTick = null;
  }

  // ---------- lệnh ----------

  /**
   * Mở dataset (pha `closed` → `ready`). `resume` đi nguyên xuống recorder (C9 `DatasetBeginOptions.resume`);
   * lỗi kho của recorder (`dataset.state` `exists`/`locked`, `dataset.meta_invalid` `resume_mismatch`) đi lên
   * nguyên mã, pha giữ `closed`. Đếm episode tiếp từ `ack.dataset` khi kho đã có episode.
   */
  async open(p: {
    readonly repoId: string;
    readonly fps: number;
    readonly meta: DatasetMeta;
    readonly cameras: readonly string[];
    /** Vắng là `false` (ghi mới). */
    readonly resume?: boolean;
  }): Promise<RecordStatus> {
    if (!this.o.port) throw failure('runtime.recorder_unavailable', 'không có cổng tới recorder');
    if (this.phaseValue !== 'closed') {
      throw failure('runtime.invalid_state', `dataset đang mở (${this.phaseValue})`, {
        phase: this.phaseValue,
      });
    }
    const names = (key: string): readonly string[] => {
      const f = p.meta.features[key];
      if (!f?.names) throw failure('runtime.invalid_argument', `meta thiếu đặc trưng ${key}`);
      return f.names;
    };
    const stateNames = names('observation.state');
    const actionNames = names('action');
    const ack = await this.request(
      {
        type: 'open',
        version: RECORD_LINK_VERSION,
        meta: p.meta,
        cameras: p.cameras,
        resume: p.resume === true,
      },
      this.o.openTimeoutMs,
    );
    this.repoId = p.repoId;
    this.fpsValue = p.fps;
    this.stateNames = stateNames;
    this.actionNames = actionNames;
    this.episodes = ack.dataset?.totalEpisodes ?? 0;
    this.totalFrames = ack.dataset?.totalFrames ?? 0;
    this.nextIndex = this.episodes;
    this.lastEpisode = undefined;
    this.lastError = undefined;
    this.recovery = ack.dataset?.recovery;
    this.recorder = null;
    this.resetEpisode();
    this.setPhase('ready');
    return this.status();
  }

  /** Mở episode (recorder xác nhận); pha vẫn `ready` tới khi runtime gọi `markRecording`. */
  async begin(task: string): Promise<number> {
    if (this.phaseValue === 'closed') throw failure('runtime.invalid_state', 'chưa openDataset');
    if (this.phaseValue === 'saving') throw failure('runtime.busy', 'đang lưu episode trước');
    if (this.phaseValue === 'recording') throw failure('runtime.invalid_state', 'đang ghi');
    const ack = await this.request({ type: 'episode.begin', task });
    return ack.episode?.index ?? this.nextIndex;
  }

  /** Episode đã mở: bắt đầu nhận tick. */
  markRecording(index: number): void {
    this.episodeIndex = index;
    this.resetEpisode();
    this.lastError = undefined;
    this.lastHeard = Math.max(this.lastHeard, this.o.clock.now());
    this.setPhase('recording');
    this.watch();
  }

  /** Mốc đầu tick. */
  tick(tick: number, t: number): void {
    if (this.phaseValue !== 'recording') return;
    this.openTick = tick;
    this.post({ type: 'tick', tick, t });
  }

  /**
   * Mẫu cuối tick: dựng vector theo `names` của meta, dùng lại số đọc trước / goal cuối khi mất gói. Trả lỗi
   * `dataset.realtime` (`gap`) khi quá `MAX_HELD_RUN` tick liền có `held`, hoặc (`no_reading`) khi một khớp không
   * có giá trị hữu hạn ở mọi nguồn; mẫu đó không gửi, bên gọi bỏ episode. Mẫu gửi đi không bao giờ chứa NaN.
   */
  sample(s: RecordTickSample): ContractError | null {
    if (this.phaseValue !== 'recording') return null;
    // Nơi nhận gắn vào giữa tick: tick này chưa có mốc đầu tick, mẫu đầu tiên là của tick sau.
    if (this.openTick !== s.tick) return null;
    this.openTick = null;
    // Mỗi phần tử lấy giá trị hữu hạn đầu tiên theo đúng nghĩa của `record-link`: state chỉ từ số đọc follower
    // (`present` → state trước của episode → `lastPresent`), action chỉ từ lệnh (`goal` → action trước, tức goal
    // cuối đã gửi). Phần tử nào không lấy từ nguồn chính của tick (`present`, `goal`) thì đặt bit `held` tương
    // ứng. Không bao giờ gửi NaN (writer từ chối khung đó bằng `dataset.frame_invalid`).
    const state = this.vector(this.stateNames, s.present, [this.lastStateByName, s.lastPresent]);
    const action = this.vector(this.actionNames, s.goal, [this.lastActionByName]);
    if (!state || !action) {
      // Thiếu hẳn một khớp: không gửi mẫu, bỏ episode (mốc tick đã gửi nên không để tick mở).
      return {
        code: 'dataset.realtime',
        message: `tick ${s.tick} chưa có giá trị hữu hạn cho mọi khớp`,
        retryable: true,
        detail: { kind: 'no_reading', tick: s.tick, missing: state ? 'action' : 'state' },
      };
    }
    let held = 0;
    if (!s.present || state.held) held |= RECORD_HELD.STATE;
    if (!s.sent || action.held) held |= RECORD_HELD.ACTION;
    if (held !== 0) {
      this.heldRun++;
      if (this.heldRun > MAX_HELD_RUN) {
        return {
          code: 'dataset.realtime',
          message: `${this.heldRun} tick liền thiếu số đọc hoặc lệnh`,
          retryable: true,
          detail: { kind: 'gap', ticks: this.heldRun, tick: s.tick },
        };
      }
      this.heldFrames++;
    } else {
      this.heldRun = 0;
    }
    this.lastStateByName = byName(this.stateNames, state.values);
    this.lastActionByName = byName(this.actionNames, action.values);
    this.frames++;
    this.post(
      { type: 'sample', tick: s.tick, t: s.t, state: state.values, action: action.values, held },
      [state.values.buffer, action.values.buffer],
    );
    this.emit(false);
    return null;
  }

  /**
   * Vector theo thứ tự tên: mỗi phần tử lấy ở `primary` nếu hữu hạn, không thì giá trị hữu hạn đầu tiên trong
   * `fallbacks` (`held = true`). Một phần tử không có giá trị hữu hạn ở đâu cả: `null`.
   */
  private vector(
    names: readonly string[],
    primary: Readonly<Record<string, number>> | null,
    fallbacks: readonly (Readonly<Record<string, number>> | null)[],
  ): { readonly values: Float32Array; readonly held: boolean } | null {
    const values = new Float32Array(names.length);
    let held = false;
    for (let i = 0; i < names.length; i++) {
      const n = names[i]!;
      let v = primary?.[n];
      if (v === undefined || !Number.isFinite(v)) {
        held = true;
        v = undefined;
        for (const src of fallbacks) {
          const x = src?.[n];
          if (x !== undefined && Number.isFinite(x)) {
            v = x;
            break;
          }
        }
      }
      if (v === undefined) return null;
      values[i] = v;
    }
    return { values, held };
  }

  private closeEpisode(error: ContractError | undefined): void {
    this.episodeIndex = null;
    this.resetEpisode();
    this.lastError = error;
    this.phaseValue = 'ready';
    this.emit(true);
  }

  /** Bỏ episode đang mở (runtime chủ động): gửi `episode.discard`, không chờ xác nhận. */
  discard(reason?: ContractError): void {
    if (this.phaseValue !== 'recording') return;
    this.post(
      reason
        ? { type: 'episode.discard', seq: ++this.seq, reason }
        : {
            type: 'episode.discard',
            seq: ++this.seq,
          },
    );
    this.closeEpisode(reason);
  }

  /** Chốt episode: pha `saving` ngay; promise xong khi recorder xác nhận episode đã nằm trong kho. */
  end(): Promise<EpisodeResult> {
    if (this.phaseValue !== 'recording') {
      return Promise.reject(failure('runtime.invalid_state', 'không có episode đang ghi'));
    }
    const frames = this.frames;
    this.phaseValue = 'saving';
    this.emit(true);
    return this.request({ type: 'episode.end' }).then(
      (ack) => {
        const ep: EpisodeResult = ack.episode ?? {
          index: this.episodeIndex ?? this.nextIndex,
          frames,
        };
        this.episodes++;
        this.totalFrames += ep.frames;
        this.nextIndex = ep.index + 1;
        this.lastEpisode = ep;
        this.episodeIndex = null;
        this.resetEpisode();
        if (this.phaseValue === 'saving') this.setPhase('ready');
        return ep;
      },
      (e: unknown) => {
        const err = e instanceof RuntimeFailure ? e.error : unavailable('lưu episode lỗi');
        if (this.phaseValue === 'saving') {
          this.episodeIndex = null;
          this.resetEpisode();
          this.lastError = err;
          this.setPhase('ready');
        }
        throw e instanceof RuntimeFailure ? e : new RuntimeFailure(err);
      },
    );
  }

  /** Đóng writer (pha `ready` → `closed`). */
  async finalize(): Promise<DatasetHandle> {
    if (this.phaseValue === 'closed') throw failure('runtime.invalid_state', 'chưa openDataset');
    if (this.phaseValue === 'saving') throw failure('runtime.busy', 'đang lưu episode');
    if (this.phaseValue === 'recording') throw failure('runtime.invalid_state', 'đang ghi');
    const ack = await this.request({ type: 'finalize' });
    const handle: DatasetHandle = ack.dataset ?? {
      repoId: this.repoId ?? '',
      totalEpisodes: this.episodes,
      totalFrames: this.totalFrames,
      files: [],
    };
    this.repoId = null;
    this.fpsValue = null;
    this.recovery = undefined;
    this.setPhase('closed');
    return handle;
  }
}

function byName(names: readonly string[], v: Float32Array): Record<string, number> {
  const out: Record<string, number> = {};
  names.forEach((n, i) => {
    out[n] = v[i]!;
  });
  return out;
}
