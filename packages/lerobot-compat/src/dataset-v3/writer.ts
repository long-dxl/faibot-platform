// SPDX-License-Identifier: Apache-2.0
// Writer dataset LeRobot v3.0 (C9): parquet dữ liệu, video mp4 mỗi camera, `meta/episodes`,
// `meta/tasks.parquet`, `meta/info.json`, đúng bố cục và schema của lerobot 0.6.1.
// Khác LeRobot có chủ ý (ARCHITECTURE §4): mỗi episode một file data, một file meta/episodes và một
// file mp4 mỗi camera (LeRobot gộp tới 100/200 MB mỗi file, `from_timestamp` vì thế luôn là 0 ở đây);
// `LeRobotDataset` đọc cả hai cách như nhau.
// Thứ tự ghi khi chốt episode: videos → data → meta/episodes → tasks → stats.json → info.json. `info.json` ghi
// sau cùng và mỗi file thay nguyên tử nên dataset trên kho luôn ở trạng thái load được; file đánh dấu
// `.faibotic/open.json` và khôi phục sau crash, ghi tiếp (`resume`): `recovery.ts` (WP-305b).
// Stats (WP-304b): mỗi `endEpisode` tính stats của episode như `compute_episode_stats` (ảnh lấy mẫu
// xấp xỉ từ khung giữ trong RAM theo `ImageSampler`, xem README), ghi cột `stats/…` vào `meta/episodes` và gộp vào `stats.json`
// như `save_episode`; ghi tiếp thì gộp với `stats.json` cũ như `load_stats`.
// Video: `addFrame` đưa ảnh vào bộ mã hoá ngay (không đệm khung thô), theo dõi hàng đợi mã hoá; vượt
// trần thì episode hỏng với `dataset.realtime` (`kind = 'encode_queue'`), không ghi dữ liệu lệch.
import {
  DATASET_CODEBASE_VERSION,
  DEFAULT_VIDEO_CODEC,
  type ContractError,
  type DatasetBeginOptions,
  type DatasetFrame,
  type DatasetHandle,
  type DatasetRecovery,
  type DatasetStore,
  type DatasetStoreLock,
  type DatasetWriter,
  type DatasetWriterStatus,
  type EpisodeResult,
  type VideoCodec,
} from '@faibotic/contracts';
import type { DatasetMeta } from '@faibotic/contracts';
import { DatasetError } from './errors.ts';
import {
  episodeStatsColumns,
  foldStats,
  readEpisodeStats,
  readStats,
  statsFrames,
} from './episode-stats.ts';
import {
  DEFAULT_FEATURES,
  checkFeatures,
  hfFeatures,
  infoFeatures,
  type VectorFeature,
} from './features.ts';
import { ImageSampler, SPOOL_DIR, downsampleRgb } from './frame-spool.ts';
import {
  CHUNKS_SIZE,
  DATA_FILES_SIZE_IN_MB,
  DATA_PATH_TEMPLATE,
  INFO_PATH,
  INTERNAL_DIR,
  STATS_PATH,
  TASKS_PATH,
  VIDEO_FILES_SIZE_IN_MB,
  VIDEO_PATH_TEMPLATE,
  chunkFile,
  dataPath,
  episodesPath,
  fileOrdinal,
  isTempPath,
  videoPath,
} from './layout.ts';
import {
  arrow,
  makeTable,
  type ColumnInput,
  type ParquetDecode,
  type ParquetEncode,
} from './parquet.ts';
import {
  MARKER_PATH,
  datasetFiles,
  infoCodec,
  lockStore,
  readTasks,
  recoverLocked,
  writeMarker,
  type InfoJson,
} from './recovery.ts';
import { pyJsonDumps } from './pyjson.ts';
import {
  ImageStatsAccumulator,
  aggregateStats,
  computeVectorStats,
  statsJson,
  type DatasetStats,
  type FeatureStats,
} from './stats.ts';
import { tasksTable } from './tasks.ts';
import {
  videoInfo,
  videoPixFmt,
  type VideoBackend,
  type VideoFeature,
  type VideoTrackEncoder,
} from './video.ts';

/** Tuỳ chọn tạo writer. */
export interface V3WriterOptions {
  readonly store: DatasetStore;
  /** Hàm mã hoá parquet (`parquetEncoder(parquet-wasm đã khởi tạo)`). */
  readonly encodeParquet: ParquetEncode;
  /** Hàm giải mã parquet (`parquetDecoder(...)`); cần khi `resume` vào dataset đã có episode. */
  readonly decodeParquet?: ParquetDecode;
  /** Bộ mã hoá video; cần khi có đặc trưng video. Trình duyệt: `webCodecsVideo()`. */
  readonly video?: VideoBackend;
  /**
   * Trần hàng đợi mã hoá mỗi camera (khung đã gửi chưa ra chunk). Chạm trần thì `dataset.realtime`.
   * Mặc định bằng `fps` (1 s ảnh, ước): H.264 phần mềm trên Mac tải nặng đo được hàng đợi 15–28.
   */
  readonly maxEncodeQueue?: number;
}

const encoder = new TextEncoder();

interface Begun {
  readonly meta: DatasetMeta;
  readonly vectors: readonly VectorFeature[];
  readonly videos: readonly VideoFeature[];
  readonly codec: VideoCodec;
  readonly maxQueue: number;
}

export { tasksPandasMetadata } from './tasks.ts';

/** Khung ảnh giữ cho stats của một camera trong episode đang mở. */
interface CamState {
  readonly sampler: ImageSampler;
  /** Chuỗi đọc điểm ảnh → thu nhỏ → giữ, theo thứ tự khung; không bao giờ từ chối. */
  chain: Promise<void>;
  /** Khung đã gửi đọc điểm ảnh mà chưa xong. */
  pending: number;
  failed: boolean;
}

/** Đóng mọi ảnh của khung; khung đã đóng thì bỏ qua. */
function closeImages(frame: DatasetFrame): void {
  for (const env of Object.values(frame.images ?? {})) {
    try {
      env.frame.close();
    } catch {
      // đã đóng
    }
  }
}

/** So `meta` với `info.json` của dataset cũ; lệch thì `dataset.meta_invalid` (`resume_mismatch`). */
function checkResume(
  meta: DatasetMeta,
  codec: VideoCodec,
  hasVideo: boolean,
  info: InfoJson,
): void {
  const bad = (field: string, want: unknown, got: unknown): never => {
    throw new DatasetError(
      'dataset.meta_invalid',
      `ghi tiếp: ${field} của dataset cũ là ${JSON.stringify(got)}, phiên này ${JSON.stringify(want)}`,
      { reason: 'resume_mismatch', field },
    );
  };
  if (info.codebase_version !== DATASET_CODEBASE_VERSION)
    bad('codebase_version', DATASET_CODEBASE_VERSION, info.codebase_version);
  if (info.fps !== meta.fps) bad('fps', meta.fps, info.fps);
  if (info.robot_type !== meta.robotType) bad('robot_type', meta.robotType, info.robot_type);
  const user = Object.keys(info.features).filter((k) => !(k in DEFAULT_COLUMNS));
  const want = Object.keys(meta.features);
  if (user.join('\u0000') !== want.join('\u0000')) bad('features', want, user);
  for (const k of want) {
    const a = meta.features[k];
    const b = info.features[k];
    if (a === undefined || b === undefined) continue;
    const same =
      a.dtype === b.dtype &&
      JSON.stringify(a.shape) === JSON.stringify(b.shape) &&
      JSON.stringify(a.names) === JSON.stringify(b.names);
    if (!same) bad(`features.${k}`, a, { dtype: b.dtype, shape: b.shape, names: b.names });
  }
  const old = infoCodec(info);
  if (hasVideo && old !== codec) bad('video.codec', codec, old);
}

/** 5 cột mặc định LeRobot thêm vào `info.json`. */
const DEFAULT_COLUMNS: Readonly<Record<string, true>> = {
  timestamp: true,
  frame_index: true,
  episode_index: true,
  index: true,
  task_index: true,
};

/**
 * Kho còn file mà khôi phục sẽ dọn: file tạm, file theo chỉ số ≥ `k`, hoặc tasks/stats khi chưa chốt episode
 * nào.
 */
async function hasLeftovers(store: DatasetStore, k: number): Promise<boolean> {
  for (const p of await store.list('')) {
    if (isTempPath(p) || p.startsWith(SPOOL_DIR)) return true;
    if (p.startsWith(INTERNAL_DIR)) continue;
    const n = fileOrdinal(p);
    if (n !== null ? n >= k : k === 0 && (p === TASKS_PATH || p === STATS_PATH)) return true;
  }
  return false;
}

/** Writer v3: cài cả `begin` (C9 bản 2) và `open` (C9 v0.2, trả trạng thái dataset lúc mở). */
export type V3Writer = DatasetWriter &
  Required<Pick<DatasetWriter, 'open'>> & {
    /**
     * Ước byte trên kho cần cho mỗi giây ghi (ngoài hợp đồng C9): video và parquet. Video lấy bitrate lớn nhất
     * giữa số đo episode trước và `VIDEO_BYTES_PER_S_GUESS`. Chưa mở dataset thì 0.
     */
    estimateBytesPerSecond(): number;
  };

/** Byte video mỗi giây mỗi camera giả định khi chưa đo (H.264 2 Mbps mặc định của `webCodecsVideo`). */
export const VIDEO_BYTES_PER_S_GUESS = 250_000;

/** Tạo writer v3 ghi vào `store`. */
export function createV3Writer(opts: V3WriterOptions): V3Writer {
  const { store, encodeParquet } = opts;
  let begun: Begun | null = null;
  let finished = false;
  let lock: DatasetStoreLock | null = null;
  /** Dọn file của episode lỗi không trọn: `finalize` giữ file đánh dấu. */
  let dirty = false;
  // Ghi file đánh dấu nối tiếp nhau (addFrame đồng bộ nên không đợi được); lỗi ghi đánh dấu không làm hỏng
  // episode: file đánh dấu chỉ để báo episode nào bị loại sau crash.
  let markerChain: Promise<void> = Promise.resolve();
  const mark = (phase: 'idle' | 'recording' | 'saving', episode: number): void => {
    const repoId = begun?.meta.repoId ?? '';
    markerChain = markerChain
      .then(() => writeMarker(store, { repoId, phase, episode }))
      .catch(() => undefined);
  };
  const tasks: string[] = [];
  const files = new Set<string>();
  let totalEpisodes = 0;
  let totalFrames = 0;
  // Đệm episode đang mở: mỗi đặc trưng vector một mảng hàng; mỗi camera một bộ mã hoá.
  let buffer = new Map<string, Float32Array[]>();
  let bufferFrames = 0;
  let droppedFrames = 0;
  let tracks: Map<string, VideoTrackEncoder> | null = null;
  // `pix_fmt` của từng camera, lấy ở episode đầu chốt được (LeRobot cũng ghi `info` video một lần).
  let pixFmts = new Map<string, string>();
  // Lỗi làm hỏng episode đang mở (hàng đợi dồn, bộ mã hoá lỗi); xoá ở `discardEpisode`.
  let broken: DatasetError | null = null;
  // Stats video của episode đang mở: mỗi camera một `ImageSampler` (khung đã thu nhỏ trong RAM).
  let cams: Map<string, CamState> | null = null;
  // Dọn file đệm của episode đã chốt hoặc đã bỏ, nối tiếp nhau; `finalize` đợi xong.
  let cleanup: Promise<void> = Promise.resolve();
  // Stats đã gộp của các episode đã chốt và nội dung `stats.json` đang trên kho (trả lại khi chốt lỗi).
  let stats: DatasetStats | null = null;
  let statsBytes: Uint8Array | null = null;

  const fail = (
    code: ConstructorParameters<typeof DatasetError>[0],
    msg: string,
    detail?: ContractError['detail'],
  ): never => {
    throw new DatasetError(code, msg, detail);
  };
  const need = (): Begun => {
    if (begun === null || finished)
      return fail('dataset.state', 'writer chưa begin hoặc đã finalize');
    return begun;
  };
  const write = async (path: string, data: Uint8Array): Promise<void> => {
    try {
      await store.write(path, data);
    } catch (e) {
      if (e instanceof DatasetError) throw e;
      const name = e instanceof Error ? e.name : '';
      throw new DatasetError(
        name === 'QuotaExceededError' ? 'dataset.quota' : 'dataset.io',
        `ghi ${path} lỗi: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    files.add(path);
  };
  const encodeFailed = (key: string, e: unknown): DatasetError =>
    new DatasetError(
      'dataset.encode_failed',
      `mã hoá '${key}' lỗi: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`,
      { feature: key },
    );
  /** Lỗi của episode đang mở: lỗi đã ghi nhận, hoặc lỗi bất đồng bộ mới của bộ mã hoá. */
  const currentError = (): DatasetError | null => {
    if (broken !== null) return broken;
    for (const [key, tr] of tracks ?? []) {
      if (tr.error !== null) {
        broken = encodeFailed(key, tr.error);
        return broken;
      }
    }
    return null;
  };
  // Bitrate video đo ở episode trước cho `estimateBytesPerSecond`.
  let videoBytesPerFrame: number | null = null;
  const dropCams = (): void => {
    const old = cams;
    cams = null;
    // Đợi các lần đọc ảnh còn dở xong (để không có lỗi treo), không giữ gì thêm.
    for (const c of old?.values() ?? []) cleanup = cleanup.then(() => c.chain);
  };
  /** Bỏ episode đang mở: huỷ bộ mã hoá, xoá đệm, đếm khung bị bỏ. */
  const resetEpisode = (b: Begun, dropped: boolean): void => {
    for (const tr of tracks?.values() ?? []) tr.abort();
    tracks = null;
    dropCams();
    broken = null;
    if (dropped) droppedFrames += bufferFrames;
    buffer = new Map(b.vectors.map((v) => [v.key, []]));
    bufferFrames = 0;
  };

  const infoJson = (b: Begun, pix: ReadonlyMap<string, string>): string => {
    const vinfo: Record<string, Record<string, unknown>> = {};
    for (const v of b.videos) vinfo[v.key] = videoInfo(v, b.codec, b.meta.fps, pix.get(v.key));
    const info = {
      codebase_version: DATASET_CODEBASE_VERSION,
      fps: b.meta.fps,
      features: infoFeatures(b.meta.features, vinfo),
      total_episodes: totalEpisodes,
      total_frames: totalFrames,
      total_tasks: tasks.length,
      chunks_size: CHUNKS_SIZE,
      data_files_size_in_mb: DATA_FILES_SIZE_IN_MB,
      video_files_size_in_mb: VIDEO_FILES_SIZE_IN_MB,
      data_path: DATA_PATH_TEMPLATE,
      video_path: b.videos.length > 0 ? VIDEO_PATH_TEMPLATE : null,
      robot_type: b.meta.robotType,
      splits: { train: `0:${totalEpisodes}` },
    };
    // `write_json` của LeRobot: json.dump(indent=4, ensure_ascii=False), không xuống dòng cuối.
    return JSON.stringify(info, null, 4);
  };

  /**
   * Stats của episode đang mở như `compute_episode_stats`: mọi đặc trưng theo thứ tự của `info.json` (đặc trưng
   * người dùng rồi 5 cột mặc định), ảnh lấy mẫu `sample_indices(n)` từ đệm.
   */
  const episodeStats = async (
    b: Begun,
    ep: number,
    from: number,
    n: number,
    taskIndex: number,
  ): Promise<DatasetStats> => {
    const out: Record<string, FeatureStats> = {};
    const vectors = new Map(b.vectors.map((v) => [v.key, v]));
    const videoKeys = new Set(b.videos.map((v) => v.key));
    const ints = (f: (i: number) => number): FeatureStats =>
      computeVectorStats({
        kind: 'vector',
        dtype: 'int64',
        rows: n,
        dim: 1,
        data: Float64Array.from({ length: n }, (_, i) => f(i)),
      });
    for (const key of Object.keys({ ...b.meta.features, ...DEFAULT_FEATURES })) {
      const v = vectors.get(key);
      if (v !== undefined) {
        const rows = buffer.get(key) ?? [];
        const data = new Float32Array(n * v.length);
        rows.forEach((r, i) => data.set(r, i * v.length));
        out[key] = computeVectorStats({
          kind: 'vector',
          dtype: 'float32',
          rows: n,
          dim: v.length,
          data,
        });
      } else if (videoKeys.has(key)) {
        const cam = cams?.get(key);
        if (cam === undefined) return fail('dataset.state', `thiếu đệm ảnh '${key}'`);
        await cam.chain;
        const err = currentError();
        if (err !== null) throw err;
        const hist = cam.sampler.histogram();
        if (hist === null) return fail('dataset.state', `không có khung ảnh '${key}' cho stats`);
        out[key] = ImageStatsAccumulator.fromHistogram(hist, 3, cam.sampler.size).result();
      } else if (key === 'timestamp') {
        // LeRobot: `frame_index / fps` là float của Python (float64) trong bộ đệm episode.
        out[key] = computeVectorStats({
          kind: 'vector',
          dtype: 'float64',
          rows: n,
          dim: 1,
          data: Float64Array.from({ length: n }, (_, i) => i / b.meta.fps),
        });
      } else if (key === 'frame_index') out[key] = ints((i) => i);
      else if (key === 'episode_index') out[key] = ints(() => ep);
      else if (key === 'index') out[key] = ints((i) => from + i);
      else if (key === 'task_index') out[key] = ints(() => taskIndex);
    }
    return out;
  };

  /** Ghi mọi file của episode đang mở; lỗi thì xoá phần đã ghi rồi ném lại. */
  const saveEpisode = async (b: Begun, task: string): Promise<EpisodeResult> => {
    const ep = totalEpisodes;
    const n = bufferFrames;
    const from = totalFrames;
    let taskIndex = tasks.indexOf(task);
    const newTask = taskIndex < 0;
    if (newTask) taskIndex = tasks.length;
    const { chunk, file } = chunkFile(ep);
    const written: string[] = [];
    let taskAdded = false;
    let statsWritten = false;
    const pix = new Map(pixFmts);
    const put = async (path: string, data: Uint8Array): Promise<void> => {
      written.push(path);
      await write(path, data);
    };
    mark('saving', ep);
    await markerChain;
    try {
      // Stats trước mọi file: lỗi ở đây không để lại gì trên kho.
      const epStats = await episodeStats(b, ep, from, n, taskIndex);
      const nextStats = stats === null ? epStats : aggregateStats([stats, epStats]);
      const nextStatsBytes = encoder.encode(statsJson(nextStats));
      // Video: xả từng bộ mã hoá, đóng mp4.
      const videoColumns: ColumnInput[] = [];
      const f64 = (x: number): Float64Array => Float64Array.of(x);
      const i64 = (x: number): BigInt64Array => BigInt64Array.of(BigInt(x));
      for (const v of b.videos) {
        const tr = tracks?.get(v.key);
        if (tr === undefined) return fail('dataset.state', `thiếu bộ mã hoá '${v.key}'`);
        let mp4: Uint8Array;
        try {
          mp4 = await tr.finish();
        } catch (e) {
          throw encodeFailed(v.key, e);
        }
        if (!pix.has(v.key)) pix.set(v.key, videoPixFmt(b.codec, tr.fullRange));
        // Episode từ 1 s trở lên mới dùng làm số đo bitrate (episode quá ngắn lệch vì keyframe, đầu mp4).
        if (n >= b.meta.fps) videoBytesPerFrame = mp4.byteLength / n;
        await put(videoPath(v.key, chunk, file), mp4);
        videoColumns.push(
          { name: `videos/${v.key}/chunk_index`, values: i64(chunk), type: arrow.int64() },
          { name: `videos/${v.key}/file_index`, values: i64(file), type: arrow.int64() },
          { name: `videos/${v.key}/from_timestamp`, values: f64(0), type: arrow.float64() },
          // LeRobot: độ dài luồng trong mp4 (`get_video_duration_in_s`); mỗi khung dài đúng 1/fps.
          {
            name: `videos/${v.key}/to_timestamp`,
            values: f64(n / b.meta.fps),
            type: arrow.float64(),
          },
        );
      }

      const columns: ColumnInput[] = b.vectors.map((v) => {
        const rows = buffer.get(v.key) ?? [];
        return v.length === 1
          ? {
              name: v.key,
              values: Float32Array.from(rows, (r) => r[0] ?? 0),
              type: arrow.float32(),
            }
          : { name: v.key, values: rows, type: arrow.floatVector(v.length) };
      });
      const range = (f: (i: number) => number): BigInt64Array =>
        BigInt64Array.from({ length: n }, (_, i) => BigInt(f(i)));
      columns.push(
        // LeRobot: timestamp = frame_index / fps (float64) rồi lưu float32.
        {
          name: 'timestamp',
          values: Float32Array.from({ length: n }, (_, i) => i / b.meta.fps),
          type: arrow.float32(),
        },
        { name: 'frame_index', values: range((i) => i), type: arrow.int64() },
        { name: 'episode_index', values: range(() => ep), type: arrow.int64() },
        { name: 'index', values: range((i) => from + i), type: arrow.int64() },
        { name: 'task_index', values: range(() => taskIndex), type: arrow.int64() },
      );
      const hf = pyJsonDumps({ info: { features: hfFeatures(b.meta.features) } });
      await put(dataPath(chunk, file), encodeParquet(makeTable(columns, { huggingface: hf })));

      // Thứ tự cột như `save_episode` của LeRobot: episode, data, videos/<khoá>/…, (stats), meta/episodes.
      const episodes = makeTable([
        { name: 'episode_index', values: i64(ep), type: arrow.int64() },
        { name: 'tasks', values: [[task]], type: arrow.stringList() },
        { name: 'length', values: i64(n), type: arrow.int64() },
        { name: 'data/chunk_index', values: i64(chunk), type: arrow.int64() },
        { name: 'data/file_index', values: i64(file), type: arrow.int64() },
        { name: 'dataset_from_index', values: i64(from), type: arrow.int64() },
        { name: 'dataset_to_index', values: i64(from + n), type: arrow.int64() },
        ...videoColumns,
        ...episodeStatsColumns(epStats),
        { name: 'meta/episodes/chunk_index', values: i64(chunk), type: arrow.int64() },
        { name: 'meta/episodes/file_index', values: i64(file), type: arrow.int64() },
      ]);
      await put(episodesPath(chunk, file), encodeParquet(episodes));

      if (newTask) {
        await write(TASKS_PATH, encodeParquet(tasksTable([...tasks, task])));
        tasks.push(task);
        taskAdded = true;
      }
      // `stats.json` trước `info.json`: chết giữa hai lần ghi thì khôi phục dựng lại từ `meta/episodes`.
      statsWritten = true;
      await write(STATS_PATH, nextStatsBytes);
      totalEpisodes += 1;
      totalFrames += n;
      try {
        await write(INFO_PATH, encoder.encode(infoJson(b, pix)));
        stats = nextStats;
        statsBytes = nextStatsBytes;
        pixFmts = pix;
        mark('idle', ep + 1);
      } catch (e) {
        totalEpisodes -= 1;
        totalFrames -= n;
        throw e;
      }
    } catch (e) {
      // Không để lại file của episode hỏng; task mới của nó cũng bỏ khỏi tasks.parquet (về bản trước, hoặc
      // xoá khi chưa có episode nào). Dọn hỏng (kho đầy…) thì giữ file đánh dấu tới khi khôi phục.
      for (const p of written) {
        files.delete(p);
        await store.remove(p).catch(() => {
          dirty = true;
        });
      }
      if (statsWritten) {
        try {
          if (statsBytes === null) {
            files.delete(STATS_PATH);
            await store.remove(STATS_PATH);
          } else await store.write(STATS_PATH, statsBytes);
        } catch {
          dirty = true;
        }
      }
      if (taskAdded) {
        tasks.pop();
        try {
          if (tasks.length === 0) {
            files.delete(TASKS_PATH);
            await store.remove(TASKS_PATH);
          } else await store.write(TASKS_PATH, encodeParquet(tasksTable(tasks)));
        } catch {
          dirty = true;
        }
      }
      mark('idle', totalEpisodes);
      throw e;
    }
    return { index: ep, frames: n };
  };

  const open = async (
    meta: DatasetMeta,
    beginOpts?: DatasetBeginOptions,
  ): Promise<DatasetHandle> => {
    if (begun !== null) fail('dataset.state', 'begin đã gọi');
    const resume = beginOpts?.resume === true;
    if (!/^[\w.-]+\/[\w.-]+$/.test(meta.repoId)) {
      fail('dataset.meta_invalid', `repoId phải dạng <namespace>/<tên>: '${meta.repoId}'`);
    }
    if (!Number.isSafeInteger(meta.fps) || meta.fps < 1)
      fail('dataset.meta_invalid', 'fps phải là số nguyên dương');
    if (meta.robotType === '') fail('dataset.meta_invalid', 'robotType rỗng');
    const { vectors, videos } = checkFeatures(meta.features);
    const codec = meta.video?.codec ?? DEFAULT_VIDEO_CODEC;
    if (codec !== 'h264' && codec !== 'av1')
      fail('dataset.meta_invalid', `codec không hỗ trợ: '${String(codec)}'`);
    for (const v of videos) {
      const detail = { codec, camera: v.camera, width: v.width, height: v.height };
      if (opts.video === undefined)
        fail('dataset.codec_unsupported', 'writer không có bộ mã hoá video', detail);
      if (opts.video?.pixels === undefined)
        fail(
          'dataset.codec_unsupported',
          'bộ mã hoá không đọc được điểm ảnh để tính stats video',
          detail,
        );
      const ok = await opts.video?.supported({
        codec,
        width: v.width,
        height: v.height,
        fps: meta.fps,
      });
      if (ok !== true)
        fail(
          'dataset.codec_unsupported',
          `không mã hoá được ${codec} ${v.width}×${v.height}`,
          detail,
        );
    }
    const held = await lockStore(store);
    let recovery: DatasetRecovery;
    try {
      const r = await recoverLocked(
        store,
        opts.decodeParquet === undefined
          ? {}
          : { decode: opts.decodeParquet, encode: encodeParquet },
      );
      recovery = r.recovery;
      // File v3 lạ chỉ số ≥ K (không do writer này ghi dở): episode mới sẽ ghi đè lên, nên không mở.
      const clash = r.foreign.filter((p) => fileOrdinal(p) !== null);
      if (clash.length > 0) {
        fail(
          'dataset.state',
          `kho có ${clash.length} file theo tên dataset v3 không thuộc episode nào đã chốt và không do writer ` +
            'này ghi dở: không ghi đè, không tự xoá',
          { reason: 'unknown_layout', files: clash.slice(0, 20).join(',') },
        );
      }
      if (r.info !== null && r.info.total_episodes > 0) {
        if (!resume) {
          fail('dataset.state', 'kho đã có dataset: mở bằng resume để ghi tiếp', {
            reason: 'exists',
            episodes: r.info.total_episodes,
          });
        }
        checkResume(meta, codec, videos.length > 0, r.info);
        if (opts.decodeParquet === undefined)
          fail('dataset.state', 'ghi tiếp cần decodeParquet để đọc tasks.parquet');
        const decode = opts.decodeParquet as ParquetDecode;
        tasks.push(...(await readTasks(store, decode)));
        // Như `load_stats` rồi `aggregate_stats([stats, ep])`; thiếu `stats.json`, hoặc `stats.json` lệch số khung
        // (khôi phục không có decode để lại stats gộp cả episode dở), thì dựng lại từ `meta/episodes`.
        stats = await readStats(store);
        statsBytes = await store.read(STATS_PATH);
        const total = r.info.total_frames;
        if (stats === null || (statsFrames(stats) ?? total) !== total) {
          const eps = await readEpisodeStats(store, decode, r.info.total_episodes);
          if (eps === null && stats !== null) {
            // Dataset cũ không có cột stats/… trong meta/episodes: giữ stats.json như trước.
          } else if (eps === null) {
            fail(
              'dataset.meta_invalid',
              'ghi tiếp: dataset không có meta/stats.json và meta/episodes thiếu cột stats: không gộp được stats',
              { reason: 'missing_stats' },
            );
          } else {
            stats = foldStats(eps);
          }
        }
        totalEpisodes = r.info.total_episodes;
        totalFrames = r.info.total_frames;
        for (const v of videos) {
          const pf = r.info.features[v.key]?.info?.['video.pix_fmt'];
          if (typeof pf === 'string') pixFmts.set(v.key, pf);
        }
        for (const p of await datasetFiles(store)) files.add(p);
      }
      const maxQueue = opts.maxEncodeQueue ?? meta.fps;
      begun = { meta, vectors, videos, codec, maxQueue };
      buffer = new Map(vectors.map((v) => [v.key, []]));
      // Đánh dấu phải có trước mọi file của writer (khôi phục chỉ xoá file dataset khi có đánh dấu): lỗi thì
      // không mở.
      await writeMarker(store, {
        repoId: meta.repoId,
        phase: 'idle',
        episode: totalEpisodes,
      }).catch((e: unknown) => {
        if (e instanceof DatasetError) throw e;
        const quota = e instanceof Error && e.name === 'QuotaExceededError';
        throw new DatasetError(
          quota ? 'dataset.quota' : 'dataset.io',
          `ghi ${MARKER_PATH} lỗi: ${e instanceof Error ? e.message : String(e)}`,
        );
      });
      if (r.info !== null && r.info.total_episodes === 0) {
        // `info.json` 0 episode: ghi mới. Khôi phục đã xoá file dở của writer này; file lạ (README…) giữ nguyên.
        await store.remove(INFO_PATH);
      }
    } catch (e) {
      begun = null;
      stats = null;
      statsBytes = null;
      tasks.length = 0;
      files.clear();
      totalEpisodes = 0;
      totalFrames = 0;
      pixFmts = new Map();
      held.release();
      throw e;
    }
    lock = held;
    return {
      repoId: meta.repoId,
      totalEpisodes,
      totalFrames,
      files: [...files].sort(),
      recovery,
    };
  };

  return {
    async begin(meta, beginOpts) {
      await open(meta, beginOpts);
    },

    open,

    addFrame(frame: DatasetFrame) {
      try {
        const b = need();
        const err = currentError();
        if (err !== null) throw err;
        const keys = Object.keys(frame.values);
        if (keys.length !== b.vectors.length) {
          fail(
            'dataset.frame_invalid',
            `khung có ${keys.length} đặc trưng, cần ${b.vectors.length}`,
          );
        }
        const rows: [string, Float32Array][] = [];
        for (const v of b.vectors) {
          const x = frame.values[v.key];
          if (x === undefined) return fail('dataset.frame_invalid', `thiếu '${v.key}'`);
          if (x.length !== v.length)
            fail('dataset.frame_invalid', `'${v.key}' dài ${x.length}, cần ${v.length}`);
          for (const n of x)
            if (!Number.isFinite(n))
              fail('dataset.frame_invalid', `'${v.key}' có giá trị không hữu hạn`);
          rows.push([v.key, Float32Array.from(x)]);
        }
        const images = frame.images ?? {};
        if (Object.keys(images).length !== b.videos.length) {
          fail(
            'dataset.frame_invalid',
            `khung có ${Object.keys(images).length} ảnh, cần ${b.videos.length}`,
          );
        }
        for (const v of b.videos) {
          const env = images[v.key];
          if (env === undefined) return fail('dataset.frame_invalid', `thiếu ảnh '${v.key}'`);
          if (env.camera !== v.camera)
            fail('dataset.frame_invalid', `ảnh '${v.key}' mang camera '${env.camera}'`);
          if (env.frame.displayWidth !== v.width || env.frame.displayHeight !== v.height) {
            fail(
              'dataset.frame_invalid',
              `ảnh '${v.key}' cỡ ${env.frame.displayWidth}×${env.frame.displayHeight}, cần ${v.width}×${v.height}`,
            );
          }
        }
        if (b.videos.length > 0) {
          const backend = opts.video;
          if (backend === undefined) return fail('dataset.codec_unsupported', 'không có bộ mã hoá');
          if (tracks === null) {
            const opened = new Map<string, VideoTrackEncoder>();
            tracks = opened;
            for (const v of b.videos) {
              try {
                opened.set(
                  v.key,
                  backend.open({
                    codec: b.codec,
                    width: v.width,
                    height: v.height,
                    fps: b.meta.fps,
                  }),
                );
              } catch (e) {
                broken = encodeFailed(v.key, e);
                throw broken;
              }
            }
          }
          if (cams === null) {
            cams = new Map(
              b.videos.map((v) => [
                v.key,
                {
                  sampler: new ImageSampler(),
                  chain: Promise.resolve(),
                  pending: 0,
                  failed: false,
                },
              ]),
            );
          }
          for (const v of b.videos) {
            const pending = cams.get(v.key)?.pending ?? 0;
            if (pending >= b.maxQueue) {
              broken = new DatasetError(
                'dataset.realtime',
                `hàng đợi đọc ảnh cho stats '${v.key}' đạt ${pending} khung (trần ${b.maxQueue})`,
                { kind: 'encode_queue', feature: v.key, queue: pending, stage: 'pixels' },
              );
              throw broken;
            }
            const tr = tracks.get(v.key);
            if (tr !== undefined && tr.queue >= b.maxQueue) {
              broken = new DatasetError(
                'dataset.realtime',
                `hàng đợi mã hoá '${v.key}' đạt ${tr.queue} khung (trần ${b.maxQueue})`,
                { kind: 'encode_queue', feature: v.key, queue: tr.queue },
              );
              throw broken;
            }
          }
          for (const v of b.videos) {
            const env = images[v.key];
            if (env !== undefined) tracks.get(v.key)?.encode(env.frame, bufferFrames);
          }
          const pixels = backend.pixels?.bind(backend);
          for (const v of b.videos) {
            const env = images[v.key];
            const cam = cams.get(v.key);
            if (env === undefined || cam === undefined || pixels === undefined) continue;
            // Chỉ đọc điểm ảnh ở khung được giữ: chi phí trên đường ghi nhỏ.
            const index = bufferFrames;
            if (!cam.sampler.wants(index)) continue;
            let p: ReturnType<typeof pixels>;
            try {
              p = pixels(env.frame);
            } catch (e) {
              broken = encodeFailed(v.key, e);
              throw broken;
            }
            p.catch(() => undefined);
            const mine = cams;
            const raise = (err: DatasetError): void => {
              cam.failed = true;
              if (cams === mine && broken === null) broken = err;
            };
            cam.pending += 1;
            cam.chain = cam.chain
              .then(async () => {
                if (cam.failed) return;
                let img;
                try {
                  const px = await p;
                  if (px.width !== v.width || px.height !== v.height)
                    throw new Error(`ảnh ${px.width}×${px.height}, cần ${v.width}×${v.height}`);
                  img = downsampleRgb(px);
                } catch (e) {
                  raise(encodeFailed(v.key, e));
                  return;
                }
                cam.sampler.add(index, img);
              })
              .finally(() => {
                cam.pending -= 1;
              });
          }
          const after = currentError();
          if (after !== null) throw after;
        }
        for (const [k, row] of rows) buffer.get(k)?.push(row);
        if (bufferFrames === 0) mark('recording', totalEpisodes);
        bufferFrames += 1;
      } finally {
        closeImages(frame);
      }
    },

    estimateBytesPerSecond(): number {
      if (begun === null) return 0;
      const fps = begun.meta.fps;
      let perFrame = begun.vectors.reduce((a, v) => a + v.length * 4, 0) + 40;
      perFrame +=
        begun.videos.length * Math.max(videoBytesPerFrame ?? 0, VIDEO_BYTES_PER_S_GUESS / fps);
      return perFrame * fps;
    },

    status(): DatasetWriterStatus {
      let encodeQueue = 0;
      let bufferedBytes = 0;
      for (const tr of tracks?.values() ?? []) {
        encodeQueue = Math.max(encodeQueue, tr.queue);
        bufferedBytes += tr.bytes;
      }
      for (const c of cams?.values() ?? []) {
        encodeQueue = Math.max(encodeQueue, c.pending);
        bufferedBytes += c.sampler.bytes;
      }
      if (begun !== null) {
        const floats = begun.vectors.reduce((s, v) => s + v.length, 0);
        bufferedBytes += bufferFrames * floats * 4;
      }
      const err = currentError();
      return {
        open: bufferFrames > 0,
        episodeFrames: bufferFrames,
        episodes: totalEpisodes,
        totalFrames,
        encodeQueue,
        bufferedBytes,
        droppedFrames,
        error: err === null ? null : err.toContract(),
      };
    },

    async endEpisode(task) {
      const b = need();
      const err = currentError();
      if (err !== null) throw err;
      if (bufferFrames === 0) fail('dataset.state', 'episode rỗng');
      if (task.trim() === '') fail('dataset.frame_invalid', 'task rỗng');
      let saved = false;
      try {
        const r = await saveEpisode(b, task);
        saved = true;
        return r;
      } finally {
        // Chốt xong hay lỗi đều đóng episode: bộ mã hoá đã xả nên không ghi lại được.
        resetEpisode(b, !saved);
      }
    },

    discardEpisode() {
      const b = need();
      const had = bufferFrames > 0;
      resetEpisode(b, true);
      if (had) mark('idle', totalEpisodes);
    },

    async finalize() {
      const b = need();
      if (bufferFrames > 0)
        fail('dataset.state', 'còn episode chưa chốt: gọi endEpisode hoặc discardEpisode');
      finished = true;
      await markerChain;
      await cleanup;
      try {
        // Còn file dở của writer (dọn sau lỗi chưa sạch): giữ file đánh dấu để lần mở sau khôi phục được,
        // thay vì để kho trông như dữ liệu lạ (`unknown_layout`).
        if (!dirty && !(await hasLeftovers(store, totalEpisodes))) await store.remove(MARKER_PATH);
      } finally {
        lock?.release();
        lock = null;
      }
      const handle: DatasetHandle = {
        repoId: b.meta.repoId,
        totalEpisodes,
        totalFrames,
        files: [...files].sort(),
      };
      return handle;
    },
  };
}
