// SPDX-License-Identifier: Apache-2.0
// @faibotic/runtime/testing: recorder giả sau cổng ghi (C5 `record-link`) cho test của runtime và các lane
// khác (WP-209). Cặp cổng trong bộ nhớ giao thông điệp bằng microtask, giữ thứ tự như `MessagePort`.
import type {
  ContractError,
  DatasetHandle,
  DatasetRecovery,
  EpisodeResult,
  RecordLinkFromRecorder,
  RecordLinkPort,
  RecordLinkToRecorder,
  RecorderStatus,
} from '@faibotic/contracts';
import { RECORD_LINK_VERSION } from '@faibotic/contracts';
import type { Clock } from '../clock.ts';

/** Một đầu của cặp cổng trong bộ nhớ. */
class MemoryPort<Out, In> implements RecordLinkPort<Out, In> {
  onmessage: ((ev: { readonly data: In }) => void) | null = null;
  peer: MemoryPort<In, Out> | null = null;
  closed = false;

  postMessage(message: Out): void {
    const peer = this.peer;
    if (this.closed || !peer) return;
    queueMicrotask(() => {
      if (!peer.closed) peer.onmessage?.({ data: message });
    });
  }
}

/** Cặp cổng nối runtime với recorder giả (thay `MessageChannel` trong test). */
export function createRecordLinkPair(): {
  readonly runtime: RecordLinkPort<RecordLinkToRecorder, RecordLinkFromRecorder>;
  readonly recorder: RecordLinkPort<RecordLinkFromRecorder, RecordLinkToRecorder>;
} {
  const a = new MemoryPort<RecordLinkToRecorder, RecordLinkFromRecorder>();
  const b = new MemoryPort<RecordLinkFromRecorder, RecordLinkToRecorder>();
  a.peer = b;
  b.peer = a;
  return { runtime: a, recorder: b };
}

/** Một mẫu recorder giả đã nhận. */
export interface FakeSample {
  readonly tick: number;
  readonly t: number;
  readonly state: Float32Array;
  readonly action: Float32Array;
  readonly held: number;
}

/** Một episode recorder giả đã nhận. */
export interface FakeEpisode {
  readonly index: number;
  readonly task: string;
  readonly samples: FakeSample[];
  /** Mốc `tick` đã nhận (kể cả mốc cuối chưa có mẫu khi dừng giữa tick). */
  readonly ticks: number[];
  /** `sample` không có mốc `tick` cùng số đứng ngay trước: lỗi ghép. */
  joinErrors: number;
}

export interface FakeRecorderOptions {
  readonly clock: Clock;
  readonly port: RecordLinkPort<RecordLinkFromRecorder, RecordLinkToRecorder>;
  /** Chu kỳ gửi `status` khi dataset đang mở (ms), mặc định 250 (4 Hz). */
  readonly statusEveryMs?: number;
  /** Thời gian lưu một episode (ms), mặc định 50. */
  readonly saveMs?: number;
  /**
   * Kho đã có dataset từ lần ghi trước (giả `createV3Writer.open` của C9 v0.2). Không `resume` mà kho có episode:
   * `dataset.state` (`exists`); `resume`: ack mang `dataset` kèm `recovery`, episode mới nối sau `episodes`.
   */
  readonly existing?: {
    readonly episodes: number;
    readonly frames: number;
    readonly recovery?: DatasetRecovery;
  };
}

/**
 * Recorder giả: làm theo lệnh của runtime, xác nhận mọi lệnh có `seq`, gửi `status` định kỳ, đếm mẫu theo
 * episode. `silent = true` thì không gửi gì nữa (recorder treo); `failNext` làm lệnh kế tiếp cùng loại lỗi.
 */
export class FakeRecorder {
  readonly episodes: FakeEpisode[] = [];
  readonly discarded: { readonly episode: FakeEpisode; readonly reason?: ContractError }[] = [];
  readonly log: RecordLinkToRecorder['type'][] = [];
  /** Cờ `resume` của từng lệnh `open` đã nhận. */
  readonly opens: { readonly resume: boolean }[] = [];
  open = false;
  finalized = false;
  silent = false;
  failNext: { readonly type: RecordLinkToRecorder['type']; readonly error: ContractError } | null =
    null;
  current: FakeEpisode | null = null;
  private readonly o: FakeRecorderOptions;
  private repoId = '';
  private lastTick: number | null = null;
  private beating = false;

  constructor(o: FakeRecorderOptions) {
    this.o = o;
    o.port.onmessage = (ev) => this.receive(ev.data);
  }

  /** Episode đã chốt. */
  get saved(): readonly FakeEpisode[] {
    return this.episodes;
  }

  private send(m: RecordLinkFromRecorder): void {
    if (!this.silent) this.o.port.postMessage(m);
  }

  /** Episode và khung đã chốt trong kho (kể cả của lần ghi trước khi `existing`). */
  private base(): { readonly episodes: number; readonly frames: number } {
    const ex = this.o.existing;
    return {
      episodes: (ex?.episodes ?? 0) + this.episodes.length,
      frames: (ex?.frames ?? 0) + this.episodes.reduce((n, e) => n + e.samples.length, 0),
    };
  }

  status(): RecorderStatus {
    const b = this.base();
    return {
      t: this.o.clock.timeOrigin + this.o.clock.now(),
      episodes: b.episodes,
      totalFrames: b.frames,
      reusedImages: 0,
      encodeQueue: 0,
      imageLagP95Ms: null,
      storage: null,
    };
  }

  private heartbeat(): void {
    if (this.beating) return;
    this.beating = true;
    const clock = this.o.clock;
    const every = this.o.statusEveryMs ?? 250;
    void (async () => {
      while (this.open) {
        this.send({ type: 'status', status: this.status() });
        await clock.sleepUntil(clock.now() + every);
      }
      this.beating = false;
    })();
  }

  /** Dừng nhịp sống (cuối test). */
  close(): void {
    this.open = false;
  }

  /** Recorder tự bỏ episode đang mở (giả lỗi mã hoá, quota…). */
  abort(error: ContractError): void {
    const ep = this.current;
    if (!ep) return;
    this.current = null;
    this.discarded.push({ episode: ep, reason: error });
    this.send({ type: 'abort', error });
  }

  private receive(m: RecordLinkToRecorder): void {
    this.log.push(m.type);
    if (m.type === 'open') this.opens.push({ resume: m.resume });
    if (this.silent) return;
    if ('seq' in m && this.failNext?.type === m.type) {
      const { error } = this.failNext;
      this.failNext = null;
      this.send({ type: 'ack', seq: m.seq, ok: false, error });
      return;
    }
    switch (m.type) {
      case 'open':
        if (m.version !== RECORD_LINK_VERSION) {
          this.send({
            type: 'ack',
            seq: m.seq,
            ok: false,
            error: { code: 'dataset.meta_invalid', message: `phiên bản cổng ${m.version}` },
          });
          return;
        }
        {
          const ex = this.o.existing;
          const base = this.base();
          if (ex && ex.episodes > 0 && !m.resume) {
            this.send({
              type: 'ack',
              seq: m.seq,
              ok: false,
              error: {
                code: 'dataset.state',
                message: 'kho đã có dataset: mở bằng resume để ghi tiếp',
                detail: { reason: 'exists', episodes: ex.episodes },
              },
            });
            return;
          }
          this.open = true;
          this.finalized = false;
          this.repoId = m.meta.repoId;
          const recovery = ex?.recovery;
          // Như recorder thật: ack mang dataset khi kho đã có episode hoặc vừa dọn lần ghi chết giữa chừng.
          if (base.episodes > 0 || recovery?.state === 'recovered') {
            const dataset: DatasetHandle = {
              repoId: this.repoId,
              totalEpisodes: base.episodes,
              totalFrames: base.frames,
              files: [],
              ...(recovery ? { recovery } : {}),
            };
            this.send({ type: 'ack', seq: m.seq, ok: true, dataset });
          } else {
            this.send({ type: 'ack', seq: m.seq, ok: true });
          }
        }
        this.heartbeat();
        return;
      case 'episode.begin': {
        const index = this.base().episodes;
        this.current = { index, task: m.task, samples: [], ticks: [], joinErrors: 0 };
        this.lastTick = null;
        this.send({ type: 'ack', seq: m.seq, ok: true, episode: { index, frames: 0 } });
        return;
      }
      case 'tick':
        this.current?.ticks.push(m.tick);
        this.lastTick = m.tick;
        return;
      case 'sample': {
        const ep = this.current;
        if (!ep) return;
        if (this.lastTick !== m.tick) ep.joinErrors++;
        this.lastTick = null;
        ep.samples.push({ tick: m.tick, t: m.t, state: m.state, action: m.action, held: m.held });
        return;
      }
      case 'episode.end': {
        const ep = this.current;
        this.current = null;
        const clock = this.o.clock;
        void clock.sleepUntil(clock.now() + (this.o.saveMs ?? 50)).then(() => {
          if (!ep) {
            this.send({
              type: 'ack',
              seq: m.seq,
              ok: false,
              error: { code: 'dataset.state', message: 'không có episode' },
            });
            return;
          }
          this.episodes.push(ep);
          const episode: EpisodeResult = { index: ep.index, frames: ep.samples.length };
          this.send({ type: 'ack', seq: m.seq, ok: true, episode });
        });
        return;
      }
      case 'episode.discard': {
        const ep = this.current;
        this.current = null;
        if (ep) this.discarded.push({ episode: ep, ...(m.reason ? { reason: m.reason } : {}) });
        this.send({ type: 'ack', seq: m.seq, ok: true });
        return;
      }
      case 'finalize': {
        this.open = false;
        this.finalized = true;
        const b = this.base();
        const dataset: DatasetHandle = {
          repoId: this.repoId,
          totalEpisodes: b.episodes,
          totalFrames: b.frames,
          files: [],
        };
        this.send({ type: 'ack', seq: m.seq, ok: true, dataset });
        return;
      }
    }
  }
}

export {
  FAKE_M1_FORMAT,
  FAKE_M1_JOINTS,
  FAKE_M1_JOINT_SPECS,
  FAKE_M1_LIMITS,
  FAKE_M1_PAIRS,
  FAKE_M1_SERVOS,
  FAKE_M1_TYPE,
  FAKE_M1_WHEELS,
  FakeM1Arm,
  FakeM1Procedure,
  fakeM1Calibration,
  fakeM1Plugin,
  type FakeM1Options,
  type FakeM1Write,
} from './fake-m1.ts';
