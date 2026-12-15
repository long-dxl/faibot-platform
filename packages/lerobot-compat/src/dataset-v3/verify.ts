// SPDX-License-Identifier: Apache-2.0
// Kiểm toàn vẹn dataset v3.0 trên kho (EC.D.1, EC.D.2): một hàm dùng chung cho ghi tiếp, khôi phục, đọc lại và tải lên,
// gọi trước khi chạm vào kho. Chỉ đọc, không sửa file nào.
//
// Kiểm phần đã chốt (episode `< total_episodes`), theo thứ tự info → tasks → meta/episodes → data → mp4 → stats:
// - `meta/info.json`: UTF-8 hợp lệ, JSON, `codebase_version` v3.0, `fps`, `total_*`, `features`.
// - `meta/tasks.parquet`: giải mã được, `task_index` liền 0…n-1, số task khớp `total_tasks`.
// - `meta/episodes`: giải mã được; mỗi episode 0…K-1 đúng một hàng, `length` ≥ 1; tổng `length` = `total_frames`.
// - `data/`: mọi file mà `meta/episodes` trỏ tới có mặt, giải mã được, đủ cột; mỗi episode có đủ `frame_index`
//   0…length-1, không trùng, nằm đúng file đã ghi; số hàng = tổng `length` = `total_frames`; không có file data thừa.
// - mp4 mỗi camera: cấu trúc box đọc được (`mp4.ts`), số khung theo `stsz` bằng tổng `length` của các episode trong
//   file, rộng/cao khớp `info.json`.
// - `meta/stats.json` (nếu có): UTF-8 hợp lệ, JSON, mọi khoá là đặc trưng của `info.json`, số hữu hạn; `count` của
//   `index` bằng `total_frames`.
// File của episode chưa chốt (chỉ số file ≥ K) bỏ qua: khôi phục sẽ xoá (có dấu ghi dở) hoặc chúng là file lạ không lên Hub.
// Mọi lỗi là `DatasetError('dataset.io')`, thông điệp mở đầu bằng đường dẫn file, `detail.path`; `detail.reason` là
// `missing_files` (thiếu file) hoặc `corrupt` (file hỏng, lệch nhau).
// Giới hạn: không giải mã ảnh và không băm nội dung, nên lật byte giữa dữ liệu ảnh trong mp4 hay giữa giá trị số trong
// trang parquet mà không làm hỏng cấu trúc thì không bắt được (cần checksum từng file khi chốt episode).
import { DATASET_CODEBASE_VERSION, type DatasetStore } from '@faibotic/contracts';
import { statsFrames } from './episode-stats.ts';
import { DatasetError } from './errors.ts';
import {
  INFO_PATH,
  STATS_PATH,
  TASKS_PATH,
  dataPath,
  fileOrdinal,
  isTempPath,
  videoPath,
} from './layout.ts';
import { inspectMp4 } from './mp4.ts';
import { decodeFile, type ParquetDecode } from './parquet.ts';
import { parseStatsJson, type DatasetStats } from './stats.ts';

/** Tuỳ chọn kiểm. */
export interface VerifyOptions {
  /**
   * Nhận hai lệch mà ghi tiếp và khôi phục tự sửa được từ phần đã chốt: `tasks.parquet` thừa task cuối (của episode dở,
   * khôi phục cắt bớt) và `count` của `index` trong `stats.json` khác `total_frames` (stats gộp cả episode dở, dựng lại
   * từ cột `stats/…` của `meta/episodes`). Mặc định không nhận (trước khi tải lên).
   */
  readonly repairable?: boolean;
}

/** Kết quả kiểm khi dataset hợp lệ. */
export interface VerifyReport {
  readonly episodes: number;
  readonly frames: number;
  /** File đã kiểm, sắp xếp. */
  readonly files: readonly string[];
  /** Tổng byte đã đọc. */
  readonly bytes: number;
}

type Table = ReturnType<ParquetDecode>;
type Detail = Record<string, string | number | boolean>;

const utf8 = new TextDecoder('utf-8', { fatal: true });

function corrupt(path: string, msg: string, extra: Detail = {}): never {
  throw new DatasetError('dataset.io', `${path}: ${msg}`, { reason: 'corrupt', path, ...extra });
}

const isCount = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
const num = (x: unknown): number => Number(x);

/** Giá trị một cột Arrow thành mảng (cột thường có `toArray`; cột bọc chỉ có `at`, `length`). */
function values(c: { length: number; at(i: number): unknown }): ArrayLike<unknown> {
  const t = (c as { toArray?: () => ArrayLike<unknown> }).toArray;
  if (typeof t === 'function') return t.call(c);
  return Array.from({ length: c.length }, (_, i) => c.at(i));
}

interface Feature {
  readonly dtype: string;
  readonly shape: readonly number[];
  readonly info?: Readonly<Record<string, unknown>>;
}
interface Info {
  readonly fps: number;
  readonly total_episodes: number;
  readonly total_frames: number;
  readonly total_tasks?: number;
  readonly features: Readonly<Record<string, Feature>>;
}

interface Episode {
  readonly length: number;
  /** File `meta/episodes` chứa hàng của episode. */
  readonly meta: string;
  readonly data: string;
  readonly videos: ReadonlyMap<string, string>;
  /** `dataset_from_index` khi có cột. */
  readonly from: number | null;
  rows: number;
  filled: Uint8Array;
}

/** Kiểm toàn vẹn dataset trong `store` (xem đầu file). Hợp lệ thì trả tóm tắt; không thì ném `DatasetError`. */
export async function verifyDataset(
  store: DatasetStore,
  decode: ParquetDecode,
  opts: VerifyOptions = {},
): Promise<VerifyReport> {
  const repairable = opts.repairable === true;
  const checked = new Set<string>();
  let bytes = 0;
  const read = async (path: string): Promise<Uint8Array> => {
    let raw: Uint8Array | null;
    try {
      raw = await store.read(path);
    } catch (e) {
      if (e instanceof DatasetError) throw e;
      throw new DatasetError('dataset.io', `${path}: đọc lỗi (${String(e)})`, { path });
    }
    if (raw === null) {
      throw new DatasetError('dataset.io', `${path}: thiếu file`, {
        reason: 'missing_files',
        path,
        missing: path,
      });
    }
    checked.add(path);
    bytes += raw.byteLength;
    return raw;
  };
  const column = (
    t: Table,
    path: string,
    name: string,
  ): NonNullable<ReturnType<Table['getChild']>> => {
    const c = t.getChild(name);
    if (c === null || c === undefined) corrupt(path, `thiếu cột ${name}`);
    return c;
  };

  // info.json
  const info = parseInfo(await read(INFO_PATH));
  const k = info.total_episodes;
  if (k === 0) {
    if (info.total_frames !== 0)
      corrupt(INFO_PATH, `total_episodes 0 mà total_frames ${info.total_frames}`);
    return { episodes: 0, frames: 0, files: [...checked], bytes };
  }
  const videoKeys = Object.entries(info.features)
    .filter(([, f]) => f.dtype === 'video')
    .map(([key]) => key);
  const committed = (p: string): boolean => {
    if (!p.endsWith('.parquet') && !p.endsWith('.mp4')) return false;
    if (isTempPath(p)) return false;
    const n = fileOrdinal(p);
    return n !== null && n < k;
  };

  // tasks.parquet
  const tasksTable = decodeFile(decode, await read(TASKS_PATH), TASKS_PATH);
  const taskIdx = values(column(tasksTable, TASKS_PATH, 'task_index'));
  const taskNames = values(column(tasksTable, TASKS_PATH, 'task'));
  const nTasks = taskIdx.length;
  const seenTask = new Uint8Array(nTasks);
  for (let i = 0; i < nTasks; i++) {
    const t = num(taskIdx[i]);
    if (!Number.isSafeInteger(t) || t < 0 || t >= nTasks || seenTask[t] === 1)
      corrupt(TASKS_PATH, `task_index ${String(taskIdx[i])} lệch hoặc trùng`);
    if (typeof taskNames[i] !== 'string') corrupt(TASKS_PATH, `task ${t} không phải chuỗi`);
    seenTask[t] = 1;
  }
  if (typeof info.total_tasks === 'number') {
    if (repairable ? nTasks < info.total_tasks : nTasks !== info.total_tasks)
      corrupt(TASKS_PATH, `có ${nTasks} task, ${INFO_PATH} ghi total_tasks ${info.total_tasks}`);
  }

  // meta/episodes
  const eps = new Map<number, Episode>();
  const metaFiles = (await store.list('meta/episodes/')).filter(committed).sort();
  for (const p of metaFiles) {
    const t = decodeFile(decode, await read(p), p);
    const idx = values(column(t, p, 'episode_index'));
    const len = values(column(t, p, 'length'));
    const dc = values(column(t, p, 'data/chunk_index'));
    const df = values(column(t, p, 'data/file_index'));
    const fromCol = t.getChild('dataset_from_index') ?? undefined;
    const toCol = t.getChild('dataset_to_index') ?? undefined;
    const from = fromCol === undefined ? undefined : values(fromCol);
    const to = toCol === undefined ? undefined : values(toCol);
    const vc = videoKeys.map(
      (key) =>
        [
          key,
          values(column(t, p, `videos/${key}/chunk_index`)),
          values(column(t, p, `videos/${key}/file_index`)),
        ] as const,
    );
    for (let i = 0; i < idx.length; i++) {
      const e = num(idx[i]);
      if (!Number.isSafeInteger(e) || e < 0 || e >= k)
        corrupt(
          p,
          `episode_index ${String(idx[i])} ngoài 0…${k - 1} (total_episodes của ${INFO_PATH})`,
        );
      if (eps.has(e)) corrupt(p, `episode ${e} có hơn một hàng`);
      const length = num(len[i]);
      if (!Number.isSafeInteger(length) || length < 1 || length > info.total_frames)
        corrupt(p, `length ${String(len[i])} của episode ${e} không hợp lệ`);
      const f0 = from === undefined ? null : num(from[i]);
      if (f0 !== null && to !== undefined && num(to[i]) - f0 !== length)
        corrupt(p, `episode ${e}: dataset_to_index - dataset_from_index khác length ${length}`);
      eps.set(e, {
        length,
        meta: p,
        data: dataPath(num(dc[i]), num(df[i])),
        videos: new Map(vc.map(([key, c, f]) => [key, videoPath(key, num(c[i]), num(f[i]))])),
        from: f0,
        rows: 0,
        filled: new Uint8Array(length),
      });
    }
  }
  let sum = 0;
  for (let e = 0; e < k; e++) {
    const ep = eps.get(e);
    if (ep === undefined)
      corrupt(
        metaFiles[0] ?? 'meta/episodes/',
        `meta/episodes thiếu episode ${e} (total_episodes ${k})`,
      );
    sum += ep.length;
  }
  if (sum !== info.total_frames) {
    corrupt(
      INFO_PATH,
      `total_frames ${info.total_frames} khác tổng length ${sum} trong ${metaFiles.join(', ')}`,
    );
  }

  // data/
  const dataFiles = new Set([...eps.values()].map((x) => x.data));
  for (const p of (await store.list('data/')).filter(committed)) {
    if (!dataFiles.has(p)) corrupt(p, 'file data không thuộc episode nào trong meta/episodes');
  }
  const vectors = Object.entries(info.features).filter(
    ([, f]) => f.dtype !== 'video' && f.dtype !== 'image',
  );
  for (const p of [...dataFiles].sort()) {
    const t = decodeFile(decode, await read(p), p);
    for (const [key, f] of vectors) {
      column(t, p, key);
      const type = t.schema.fields.find((x) => x.name === key)?.type as
        { typeId: number; stride?: number } | undefined;
      const n = f.shape.reduce((a, b) => a * b, 1);
      if (type?.typeId === 16 && type.stride !== n)
        corrupt(
          p,
          `cột ${key} có ${type.stride} số mỗi hàng, ${INFO_PATH} ghi shape ${f.shape.join('×')}`,
        );
    }
    const ei = values(column(t, p, 'episode_index'));
    const fi = values(column(t, p, 'frame_index'));
    const gi = values(column(t, p, 'index'));
    const ti = values(column(t, p, 'task_index'));
    const ts = values(column(t, p, 'timestamp'));
    for (let i = 0; i < ei.length; i++) {
      const e = num(ei[i]);
      const ep = eps.get(e);
      if (ep === undefined)
        corrupt(p, `hàng ${i}: episode_index ${String(ei[i])} không có trong meta/episodes`);
      if (ep.data !== p) corrupt(p, `hàng ${i}: episode ${e} theo ${ep.meta} nằm ở ${ep.data}`);
      const f = num(fi[i]);
      if (!Number.isSafeInteger(f) || f < 0 || f >= ep.length || ep.filled[f] === 1) {
        corrupt(
          p,
          `episode ${e}: frame_index ${String(fi[i])} lệch hoặc trùng (length ${ep.length} theo ${ep.meta})`,
        );
      }
      if (ep.from !== null && num(gi[i]) !== ep.from + f)
        corrupt(p, `episode ${e} khung ${f}: index ${String(gi[i])}, mong đợi ${ep.from + f}`);
      const task = num(ti[i]);
      if (!Number.isSafeInteger(task) || task < 0 || task >= nTasks)
        corrupt(
          p,
          `episode ${e} khung ${f}: task_index ${String(ti[i])} không có trong ${TASKS_PATH}`,
        );
      if (!Number.isFinite(num(ts[i])))
        corrupt(p, `episode ${e} khung ${f}: timestamp không hữu hạn`);
      ep.filled[f] = 1;
      ep.rows += 1;
    }
  }
  for (const [e, ep] of eps) {
    if (ep.rows !== ep.length) {
      corrupt(ep.data, `episode ${e} có ${ep.rows} hàng, ${ep.meta} ghi length ${ep.length}`, {
        episode: e,
      });
    }
  }

  // mp4 mỗi camera
  for (const key of videoKeys) {
    const expected = new Map<string, number>();
    for (const ep of eps.values()) {
      const p = ep.videos.get(key) as string;
      expected.set(p, (expected.get(p) ?? 0) + ep.length);
    }
    for (const p of (await store.list(`videos/${key}/`)).filter(committed)) {
      if (!expected.has(p)) corrupt(p, 'file video không thuộc episode nào trong meta/episodes');
    }
    const vi = info.features[key]?.info;
    for (const [p, frames] of [...expected].sort(([a], [b]) => a.localeCompare(b))) {
      let track: ReturnType<typeof inspectMp4>;
      try {
        track = inspectMp4(await read(p));
      } catch (e) {
        if (e instanceof DatasetError) throw e;
        corrupt(p, `mp4 hỏng (${e instanceof Error ? e.message : String(e)})`);
      }
      if (track.frames !== frames) {
        corrupt(p, `mp4 có ${track.frames} khung, meta/episodes cộng length ${frames}`, {
          frames: track.frames,
          expected: frames,
        });
      }
      const w = vi?.['video.width'];
      const h = vi?.['video.height'];
      if (
        (typeof w === 'number' && w !== track.width) ||
        (typeof h === 'number' && h !== track.height)
      ) {
        corrupt(
          p,
          `mp4 ${track.width}×${track.height}, ${INFO_PATH} ghi ${String(w)}×${String(h)}`,
        );
      }
    }
  }

  // stats.json (không bắt buộc: ghi tiếp dựng lại từ meta/episodes)
  const statsRaw = await store.read(STATS_PATH);
  if (statsRaw !== null) {
    checked.add(STATS_PATH);
    bytes += statsRaw.byteLength;
    const raw = statsRaw;
    let stats: DatasetStats;
    try {
      stats = parseStatsJson(utf8.decode(raw));
    } catch (e) {
      corrupt(STATS_PATH, `không đọc được (${e instanceof Error ? e.message : String(e)})`);
    }
    for (const [key, fs] of Object.entries(stats)) {
      if (!(key in info.features))
        corrupt(STATS_PATH, `đặc trưng '${key}' không có trong ${INFO_PATH}`);
      for (const [name, a] of Object.entries(fs)) {
        if (!a.data.every((x) => typeof x === 'number' && Number.isFinite(x)))
          corrupt(STATS_PATH, `${key}/${name} có giá trị không phải số hữu hạn`);
      }
    }
    const n = statsFrames(stats);
    if (!repairable && n !== null && n !== info.total_frames)
      corrupt(STATS_PATH, `index/count ${n}, ${INFO_PATH} ghi total_frames ${info.total_frames}`);
  }
  return { episodes: k, frames: info.total_frames, files: [...checked].sort(), bytes };
}

/** `meta/info.json` hợp lệ tối thiểu cho việc kiểm (UTF-8 chặt, JSON, các trường tổng và đặc trưng). */
function parseInfo(raw: Uint8Array): Info {
  let v: unknown;
  try {
    v = JSON.parse(utf8.decode(raw));
  } catch (e) {
    corrupt(INFO_PATH, `không đọc được (${e instanceof Error ? e.message : String(e)})`);
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v))
    corrupt(INFO_PATH, 'không phải đối tượng JSON');
  const o = v as Record<string, unknown>;
  if (o['codebase_version'] !== DATASET_CODEBASE_VERSION)
    corrupt(
      INFO_PATH,
      `codebase_version ${JSON.stringify(o['codebase_version'])}, cần ${DATASET_CODEBASE_VERSION}`,
    );
  const fps = o['fps'];
  if (typeof fps !== 'number' || !(fps > 0))
    corrupt(INFO_PATH, `fps ${JSON.stringify(fps)} không hợp lệ`);
  for (const f of ['total_episodes', 'total_frames'] as const)
    if (!isCount(o[f])) corrupt(INFO_PATH, `${f} ${JSON.stringify(o[f])} không hợp lệ`);
  if (o['total_tasks'] !== undefined && !isCount(o['total_tasks']))
    corrupt(INFO_PATH, `total_tasks ${JSON.stringify(o['total_tasks'])} không hợp lệ`);
  const features = o['features'];
  if (features === null || typeof features !== 'object' || Array.isArray(features))
    corrupt(INFO_PATH, 'features không phải đối tượng');
  for (const [key, f] of Object.entries(features as Record<string, unknown>)) {
    const ft = f as Partial<Feature> | null;
    if (
      ft === null ||
      typeof ft !== 'object' ||
      typeof ft.dtype !== 'string' ||
      !Array.isArray(ft.shape) ||
      !ft.shape.every(isCount)
    )
      corrupt(INFO_PATH, `đặc trưng '${key}' thiếu dtype/shape`);
  }
  return o as unknown as Info;
}
