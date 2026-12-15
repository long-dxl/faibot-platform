// SPDX-License-Identifier: Apache-2.0
// Recorder (WP-303b): đầu recorder của cổng ghi C5 (`record-link`). Nhận lệnh và mẫu từ control.worker, xin
// khung camera theo mốc `tick` qua cổng camera, ghép mẫu với ảnh theo số tick rồi gọi writer v3. Runtime là
// chủ phiên; recorder chỉ làm theo lệnh, báo `status` ≥ 2 Hz và tự bỏ episode khi không giữ được nhịp.
// Mọi `VideoFrame` nhận về được đóng đúng một lần: recorder giữ một khung mỗi camera (để dùng lại khi camera
// trả `null`), đưa bản `clone()` cho writer; bỏ episode thì đóng hết.
import {
  RECORD_LINK_VERSION,
  type CameraTakeReply,
  type CameraTakeRequest,
  type ContractError,
  type DatasetBeginOptions,
  type DatasetHandle,
  type DatasetMeta,
  type DatasetStore,
  type DatasetWriter,
  type FrameEnvelope,
  type RecordLinkFromRecorder,
  type RecordLinkPort,
  type RecordLinkToRecorder,
  type RecorderStatus,
  type StorageStatus,
} from '@faibotic/contracts';
import { DatasetError } from '../dataset-v3/errors.ts';
import type { ParquetDecode, ParquetEncode } from '../dataset-v3/parquet.ts';
import type { VideoBackend } from '../dataset-v3/video.ts';
import { createV3Writer } from '../dataset-v3/writer.ts';
import { IMAGES_PREFIX } from '../dataset-v3/video.ts';

/** Đầu recorder của cổng ghi. */
export type RecorderLinkPort = RecordLinkPort<RecordLinkFromRecorder, RecordLinkToRecorder>;
/** Đầu recorder của cổng camera (recorder ↔ camera.worker). */
export type RecorderCameraPort = RecordLinkPort<CameraTakeRequest, CameraTakeReply>;

/** Kho của một dataset; `status` (OPFS) cho dung lượng. */
export type RecorderStore = DatasetStore & { status?(): Promise<StorageStatus> };

export interface RecorderOptions {
  readonly link: RecorderLinkPort;
  /** Cổng camera; cần khi dataset có camera. */
  readonly camera?: RecorderCameraPort;
  /** Mở kho cho dataset (`OpfsDatasetStore.open(meta.repoId)` trên trình duyệt). */
  readonly store: (meta: DatasetMeta) => Promise<RecorderStore>;
  readonly encodeParquet: ParquetEncode;
  /** Giải mã parquet; cần cho `open` có `resume` vào dataset đã có episode. */
  readonly decodeParquet?: ParquetDecode;
  /** Bộ mã hoá video (`webCodecsVideo()` trên trình duyệt). */
  readonly video?: VideoBackend;
  /** Trần hàng đợi mã hoá của writer. */
  readonly maxEncodeQueue?: number;
  /** Đồng hồ chung (ms); mặc định `performance.timeOrigin + performance.now()`. */
  readonly now?: () => number;
  /** Hẹn giờ lặp; trả hàm huỷ. */
  readonly every?: (ms: number, fn: () => void) => () => void;
  /** Thời gian tối đa chờ ảnh của tick cuối khi chốt episode (ms). Mặc định 500. */
  readonly endWaitMs?: number;
}

/** Nhịp `status` (4 Hz, trên mức tối thiểu 2 Hz của C5). */
export const RECORDER_STATUS_MS = 250;
/** Số giây ghi tối thiểu mà kho phải còn chỗ trước khi mở episode. */
export const MIN_RECORD_S = 60;
/** Biên an toàn nhân vào ước byte mỗi giây. */
export const SPACE_MARGIN = 1.5;
/** Ảnh cũ hơn số chu kỳ này so với tick thì bỏ episode (`camera_stale`). */
export const STALE_PERIODS = 3;

/** Một tick đang chờ ghép. */
interface Pending {
  readonly tick: number;
  readonly t: number;
  sample?: { state: Float32Array; action: Float32Array };
  taken?: Readonly<Record<string, FrameEnvelope | null>>;
}

interface Episode {
  readonly index: number;
  /** Tick đang chờ, theo thứ tự tăng. */
  readonly pending: Pending[];
  /** Khung cuối mỗi camera (recorder sở hữu). */
  readonly last: Map<string, FrameEnvelope>;
  readonly lags: number[];
  reused: number;
}

interface Open {
  readonly meta: DatasetMeta;
  readonly cameras: readonly string[];
  readonly writer: DatasetWriter;
  readonly store: RecorderStore;
  readonly periodMs: number;
}

const closeEnv = (env: FrameEnvelope | null | undefined): void => {
  try {
    env?.frame.close();
  } catch {
    // đã đóng
  }
};

const toContract = (e: unknown, fallback: DatasetError['code'] = 'dataset.io'): ContractError => {
  if (e instanceof DatasetError) return e.toContract();
  const c = (e as { code?: unknown } | null)?.code;
  const message = e instanceof Error ? e.message : String(e);
  if (typeof c === 'string' && c.includes('.')) return { code: c, message } as ContractError;
  return { code: fallback, message };
};

const realtime = (
  kind: string,
  message: string,
  extra: Record<string, unknown> = {},
): DatasetError => new DatasetError('dataset.realtime', message, { kind, ...extra });

/**
 * Mở writer theo C9 v0.2: dùng `open` khi writer có (trả trạng thái dataset lúc mở), không có thì `begin`
 * của bản 2 và trả `null`.
 */
export async function openWriter(
  writer: DatasetWriter,
  meta: DatasetMeta,
  opts: DatasetBeginOptions,
): Promise<DatasetHandle | null> {
  if (writer.open !== undefined) return writer.open(meta, opts);
  await writer.begin(meta, opts);
  return null;
}

function p95(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(0.95 * s.length))] ?? null;
}

/** Recorder đang chạy. */
export interface Recorder {
  /** Bỏ episode đang mở, dừng `status`, tháo cổng. */
  close(): void;
}

/** Gắn recorder vào cổng ghi (và cổng camera). */
export function createRecorder(opts: RecorderOptions): Recorder {
  const { link, camera } = opts;
  const now = opts.now ?? ((): number => performance.timeOrigin + performance.now());
  const every =
    opts.every ??
    ((ms: number, fn: () => void): (() => void) => {
      const id = setInterval(fn, ms);
      return () => clearInterval(id);
    });
  const endWaitMs = opts.endWaitMs ?? 500;
  let open: Open | null = null;
  let ep: Episode | null = null;
  let stopStatus: (() => void) | null = null;
  let storage: StorageStatus | null = null;
  // Chuỗi lệnh có `seq`: xử lý tuần tự, `tick`/`sample`/`taken` không chờ.
  let chain: Promise<void> = Promise.resolve();
  // Người chờ ảnh khi chốt episode.
  let onTaken: (() => void) | null = null;
  let task = '';

  const post = (m: RecordLinkFromRecorder): void => link.postMessage(m);

  const releaseEpisode = (e: Episode): void => {
    for (const p of e.pending) for (const env of Object.values(p.taken ?? {})) closeEnv(env);
    e.pending.length = 0;
    for (const env of e.last.values()) closeEnv(env);
    e.last.clear();
  };

  /** Bỏ episode đang mở (lỗi của recorder hoặc writer); báo `abort` khi `notify`. */
  const abortEpisode = (err: ContractError, notify: boolean): void => {
    const e = ep;
    if (e === null) return;
    ep = null;
    releaseEpisode(e);
    open?.writer.discardEpisode();
    if (notify) post({ type: 'abort', error: err });
  };

  const fail = (e: unknown): void => abortEpisode(toContract(e), true);

  const status = (): RecorderStatus => {
    const ws = open?.writer.status();
    return {
      t: now(),
      episodes: ws?.episodes ?? 0,
      totalFrames: ws?.totalFrames ?? 0,
      reusedImages: ep?.reused ?? 0,
      encodeQueue: ws?.encodeQueue ?? 0,
      imageLagP95Ms: open !== null && open.cameras.length > 0 ? p95(ep?.lags ?? []) : null,
      storage,
    };
  };

  const pollStorage = (): void => {
    const s = open?.store;
    if (s?.status === undefined) return;
    s.status().then(
      (v) => {
        storage = v;
      },
      () => undefined,
    );
  };

  /**
   * Trước mỗi episode: kho phải còn chỗ (ngoài phần `minFreeBytes` kho giữ lại) cho ít nhất `MIN_RECORD_S` giây
   * ghi (ước theo `estimateBytesPerSecond` của writer, đệm khung coi như không nén, cộng biên `SPACE_MARGIN`), không thì `dataset.quota` (`reason = 'insufficient_space'`, kèm số giây
   * còn ghi được) và không mở episode. Kho không báo dung lượng thì bỏ qua.
   */
  const checkSpace = async (o: Open): Promise<void> => {
    const est = (o.writer as { estimateBytesPerSecond?: () => number }).estimateBytesPerSecond?.();
    if (o.store.status === undefined || est === undefined || est <= 0) return;
    let st: StorageStatus;
    try {
      st = await o.store.status();
    } catch {
      return;
    }
    storage = st;
    // Kho tự giữ lại `minFreeBytes` (OPFS: 500 MB) và từ chối ghi khi chạm ngưỡng: phần đó không dùng được.
    const reserve = (o.store as { minFreeBytes?: number }).minFreeBytes ?? 0;
    const free = Math.max(0, st.quotaBytes - st.usageBytes - reserve);
    const perS = est * SPACE_MARGIN;
    const seconds = Math.floor(free / perS);
    if (seconds < MIN_RECORD_S) {
      throw new DatasetError(
        'dataset.quota',
        `kho còn ${Math.round(free / 1e6)} MB, đủ ghi khoảng ${seconds} s (cần tối thiểu ${MIN_RECORD_S} s)`,
        { reason: 'insufficient_space', freeBytes: free, seconds, minSeconds: MIN_RECORD_S },
      );
    }
  };

  const beat = (): void => {
    // Lỗi bất đồng bộ của bộ mã hoá giữa hai khung: bỏ episode ngay, không đợi khung sau.
    const err = open?.writer.status().error;
    if (err !== null && err !== undefined && ep !== null) abortEpisode(err, true);
    pollStorage();
    post({ type: 'status', status: status() });
  };

  /** Ghép các tick đủ mẫu và ảnh ở đầu hàng đợi, đưa vào writer. */
  const flush = (): void => {
    const o = open;
    const e = ep;
    if (o === null || e === null) return;
    const withVideo = o.cameras.length > 0;
    while (e.pending.length > 0) {
      const p = e.pending[0] as Pending;
      if (p.sample === undefined || (withVideo && p.taken === undefined)) return;
      // Nhận quyền mọi khung của tick trước khi kiểm: khung mới thay khung cuối của camera (khung cũ đóng),
      // khoá lạ đóng ngay. Từ đây `p.taken` không còn khung nào chưa có chủ; bỏ episode thì `releaseEpisode`
      // đóng khung cuối, còn bản `clone()` đã tạo thì đóng ở `drop`.
      let reused = false;
      for (const [cam, got] of Object.entries(p.taken ?? {})) {
        if (!o.cameras.includes(cam)) closeEnv(got);
      }
      for (const cam of o.cameras) {
        const got = p.taken?.[cam] ?? null;
        if (got !== null) {
          closeEnv(e.last.get(cam));
          e.last.set(cam, got);
        } else {
          reused = true;
        }
      }
      e.pending.shift();
      const images: Record<string, FrameEnvelope> = {};
      const drop = (err: DatasetError): void => {
        for (const env of Object.values(images)) closeEnv(env);
        fail(err);
      };
      for (const cam of o.cameras) {
        const cur = e.last.get(cam);
        if (cur === undefined) {
          drop(realtime('camera_stale', `camera '${cam}' chưa có khung nào`, { camera: cam }));
          return;
        }
        const lag = p.t - cur.tCaptureMs;
        e.lags.push(lag);
        if (lag > STALE_PERIODS * o.periodMs) {
          drop(
            realtime('camera_stale', `ảnh '${cam}' cũ ${lag.toFixed(0)} ms so với tick ${p.tick}`, {
              camera: cam,
              lagMs: lag,
            }),
          );
          return;
        }
        images[`${IMAGES_PREFIX}${cam}`] = {
          frame: cur.frame.clone(),
          camera: cam,
          tick: p.tick,
          tCaptureMs: cur.tCaptureMs,
        };
      }
      if (reused) e.reused += 1;
      try {
        o.writer.addFrame({
          values: { 'observation.state': p.sample.state, action: p.sample.action },
          images,
          t: p.t,
        });
      } catch (err) {
        // dataset.realtime / dataset.encode_failed / frame_invalid: bỏ episode (writer đã đóng ảnh).
        fail(err);
        return;
      }
    }
  };

  const onTick = (tick: number, t: number): void => {
    const o = open;
    const e = ep;
    if (o === null || e === null) return;
    // Tick cũ hơn 2 mốc mà vẫn thiếu mẫu hoặc ảnh: thiếu ghép quá một chu kỳ.
    const late = e.pending.find((p) => p.tick <= tick - 2);
    if (late !== undefined) {
      const missing = late.sample === undefined ? 'mẫu' : 'ảnh';
      fail(
        realtime('join', `tick ${late.tick} thiếu ${missing} quá một chu kỳ`, { tick: late.tick }),
      );
      return;
    }
    e.pending.push({ tick, t });
    if (o.cameras.length > 0) {
      if (camera === undefined) {
        fail(new DatasetError('dataset.state', 'recorder không có cổng camera'));
        return;
      }
      camera.postMessage({ type: 'take', tick, t, cameras: o.cameras });
    }
  };

  const onSample = (m: Extract<RecordLinkToRecorder, { type: 'sample' }>): void => {
    const e = ep;
    if (e === null) return;
    const p = e.pending.find((x) => x.tick === m.tick);
    if (p === undefined) {
      fail(realtime('join', `mẫu tick ${m.tick} không có mốc đầu tick`, { tick: m.tick }));
      return;
    }
    p.sample = { state: m.state, action: m.action };
    flush();
  };

  const onCamera = (r: CameraTakeReply): void => {
    const e = ep;
    const p = e?.pending.find((x) => x.tick === r.tick);
    if (e === null || p === undefined || p.taken !== undefined) {
      // Episode đã đóng hoặc tick đã bỏ: đóng khung nhận được.
      for (const env of Object.values(r.frames)) closeEnv(env);
      return;
    }
    p.taken = r.frames;
    flush();
    onTaken?.();
  };

  /** Chờ ảnh của các tick đã có mẫu (tối đa `endWaitMs`); bỏ mốc chưa có mẫu (dừng giữa tick). */
  const drain = async (): Promise<void> => {
    const e = ep;
    if (e === null) return;
    const deadline = now() + endWaitMs;
    while (ep === e && e.pending.some((p) => p.sample !== undefined)) {
      flush();
      if (ep !== e || !e.pending.some((p) => p.sample !== undefined)) break;
      const left = deadline - now();
      if (left <= 0) {
        fail(realtime('join', 'thiếu ảnh của tick cuối khi chốt episode'));
        return;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(left, 20));
        onTaken = (): void => {
          clearTimeout(timer);
          resolve();
        };
      });
      onTaken = null;
    }
    // Mốc đầu tick chưa có mẫu (runtime dừng giữa tick) không tính là thiếu ghép; `releaseEpisode` đóng ảnh của nó.
  };

  type Cmd = Exclude<RecordLinkToRecorder, { type: 'tick' } | { type: 'sample' }>;

  const run = async (m: Cmd): Promise<RecordLinkFromRecorder> => {
    const ok = { type: 'ack', seq: m.seq, ok: true } as const;
    switch (m.type) {
      case 'open': {
        if (m.version !== RECORD_LINK_VERSION) {
          throw new DatasetError(
            'dataset.state',
            `cổng ghi phiên bản ${m.version}, cần ${RECORD_LINK_VERSION}`,
          );
        }
        if (open !== null) throw new DatasetError('dataset.state', 'đã mở dataset');
        const keys = Object.keys(m.meta.features).filter((k) => k.startsWith(IMAGES_PREFIX));
        const want = m.cameras.map((c) => `${IMAGES_PREFIX}${c}`);
        if (keys.join() !== want.join()) {
          throw new DatasetError(
            'dataset.meta_invalid',
            'cameras không khớp đặc trưng ảnh của meta',
          );
        }
        const store = await opts.store(m.meta);
        const writer: DatasetWriter = createV3Writer({
          store,
          encodeParquet: opts.encodeParquet,
          ...(opts.decodeParquet === undefined ? {} : { decodeParquet: opts.decodeParquet }),
          ...(opts.video === undefined ? {} : { video: opts.video }),
          ...(opts.maxEncodeQueue === undefined ? {} : { maxEncodeQueue: opts.maxEncodeQueue }),
        });
        // `resume`: writer khôi phục kho rồi nối sau các episode đã chốt; ack mang trạng thái dataset lúc mở.
        // C9 v0.2: `open` là tuỳ chọn; writer không có thì `begin` và ack không mang `dataset`.
        const dataset = await openWriter(writer, m.meta, { resume: m.resume });
        open = {
          meta: m.meta,
          cameras: [...m.cameras],
          writer,
          store,
          periodMs: 1000 / m.meta.fps,
        };
        pollStorage();
        stopStatus = every(RECORDER_STATUS_MS, beat);
        // Ack mang dataset khi đã có episode hoặc vừa dọn lần ghi chết giữa chừng (UI báo episode bị loại).
        return dataset !== null &&
          (dataset.totalEpisodes > 0 || dataset.recovery?.state === 'recovered')
          ? { ...ok, dataset }
          : ok;
      }
      case 'episode.begin': {
        const o = open;
        if (o === null) throw new DatasetError('dataset.state', 'chưa mở dataset');
        if (ep !== null) throw new DatasetError('dataset.state', 'episode đang mở');
        if (m.task.trim() === '') throw new DatasetError('dataset.frame_invalid', 'task rỗng');
        await checkSpace(o);
        const index = o.writer.status().episodes;
        ep = { index, pending: [], last: new Map(), lags: [], reused: 0 };
        task = m.task;
        return { ...ok, episode: { index, frames: 0 } };
      }
      case 'episode.end': {
        const o = open;
        if (o === null || ep === null)
          throw new DatasetError('dataset.state', 'không có episode đang mở');
        await drain();
        if (ep === null) {
          throw new DatasetError('dataset.state', 'episode đã bị bỏ trước khi chốt');
        }
        const e = ep;
        ep = null;
        releaseEpisode(e);
        try {
          const episode = await o.writer.endEpisode(task);
          return { ...ok, episode };
        } catch (err) {
          o.writer.discardEpisode();
          throw err;
        }
      }
      case 'episode.discard':
        abortEpisode(m.reason ?? { code: 'dataset.state', message: 'bỏ episode' }, false);
        return ok;
      case 'finalize': {
        const o = open;
        if (o === null) throw new DatasetError('dataset.state', 'chưa mở dataset');
        abortEpisode({ code: 'dataset.state', message: 'finalize' }, false);
        const dataset = await o.writer.finalize();
        stopStatus?.();
        stopStatus = null;
        post({ type: 'status', status: status() });
        open = null;
        return { ...ok, dataset };
      }
    }
  };

  link.onmessage = (ev): void => {
    const m = ev.data;
    if (m.type === 'tick') {
      onTick(m.tick, m.t);
      return;
    }
    if (m.type === 'sample') {
      onSample(m);
      return;
    }
    chain = chain.then(async () => {
      try {
        post(await run(m));
      } catch (err) {
        post({ type: 'ack', seq: m.seq, ok: false, error: toContract(err, 'dataset.state') });
      }
    });
  };
  if (camera !== undefined) camera.onmessage = (ev): void => onCamera(ev.data);

  return {
    close() {
      abortEpisode({ code: 'dataset.state', message: 'đóng recorder' }, false);
      stopStatus?.();
      stopStatus = null;
      link.onmessage = null;
      if (camera !== undefined) camera.onmessage = null;
    },
  };
}
