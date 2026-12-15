// SPDX-License-Identifier: Apache-2.0
// Ghi bền và khôi phục sau crash (WP-305b, C9 v0.2).
//
// Mốc chốt là `meta/info.json`: writer ghi mọi file của một episode trước (videos → data → meta/episodes →
// tasks), `info.json` sau cùng, mỗi file thay nguyên tử (`DatasetStore.write`). Nên sau khi tab chết, dataset
// trên kho luôn là K episode đầu trọn vẹn (K = `total_episodes` của `info.json`) cộng có thể vài file của
// episode K dở dang. Khôi phục = xoá các file đó và file tạm của kho; K episode đầu không đụng tới.
//
// File đánh dấu `.faibotic/open.json` (ngoài dataset: LeRobot không đọc, không upload): writer ghi khi `begin`,
// khi episode bắt đầu nhận khung, khi bắt đầu lưu và sau khi chốt; xoá khi `finalize`. Còn file này lúc mở
// nghĩa là lần trước chết giữa chừng; trường `episode` cho biết episode nào bị loại.
//
// Nhận diện file của episode dở theo tên `chunk-XXX/file-YYY` (chỉ số file = chunk·1000 + file ≥ K). Writer này
// ghi mỗi episode một file nên chỉ số file trùng chỉ số episode; dataset do LeRobot Python ghi (nhiều episode
// một file) có chỉ số file luôn nhỏ hơn K nên không bao giờ bị xoá.
//
// Chưa có episode nào chốt (không có `info.json` hoặc `total_episodes = 0`) mà kho có file dataset: chỉ dọn khi
// còn file đánh dấu của writer này (lần ghi đầu chết giữa chừng). Không có đánh dấu thì đó là dữ liệu không do
// writer này ghi dở (ví dụ bản chép dataset Python thiếu `info.json`): báo `dataset.state`
// (`reason = 'unknown_layout'`), không xoá gì, kể cả file tạm.
//
// Chỉ có file đánh dấu mới cho phép xoá file dataset. Writer ghi đánh dấu xong mới ghi file nào khác (`open` lỗi
// nếu không ghi được) và chỉ xoá đánh dấu khi kho không còn file dở, nên không có đánh dấu thì mọi file dataset
// đều không phải phần dở của writer này: chỉ xoá file tạm của kho, file theo tên v3 với chỉ số ≥ K (ví dụ dataset
// Python thêm tay) và file ngoài bố cục v3.0 (README, `.gitattributes`, `.cache/` của huggingface_hub) giữ
// nguyên, báo trong `foreign`. Ghi tiếp khi có file lạ chỉ số ≥ K (writer sẽ ghi đè) thì từ chối.
//
// Stats (WP-304b): writer ghi `stats.json` ngay trước `info.json`, nên chết giữa hai lần ghi thì `stats.json` gộp
// cả episode dở. Có đánh dấu và `decode`: `count` của cột `index` trong `stats.json` khác `total_frames` (hoặc
// thiếu file) thì dựng lại `stats.json` từ cột `stats/…` của các episode đã chốt trong `meta/episodes`, gộp dần
// như `save_episode`. Không có `decode` thì không dựng lại được (Studio và writer luôn truyền). File đệm khung
// ảnh `.faibotic/frames/` của bản writer cũ (đệm trên kho) luôn xoá nếu còn sót.

import type {
  DatasetEpisodeInfo,
  DatasetRecovery,
  DatasetStore,
  DatasetStoreLock,
  DatasetSummary,
  VideoCodec,
} from '@faibotic/contracts';
import { foldStats, readEpisodeStats, readStats, statsFrames } from './episode-stats.ts';
import { DatasetError } from './errors.ts';
import { SPOOL_DIR } from './frame-spool.ts';
import {
  INFO_PATH,
  INTERNAL_DIR,
  STATS_PATH,
  TASKS_PATH,
  dataPath,
  episodesPath,
  fileOrdinal,
  isDatasetPath,
  isTempPath,
  isV3Path,
  videoPath,
} from './layout.ts';
import { decodeFile, type ParquetDecode, type ParquetEncode } from './parquet.ts';
import { statsJson } from './stats.ts';
import { tasksTable } from './tasks.ts';
import { verifyDataset } from './verify.ts';
/** File đánh dấu "writer đang mở" (xem đầu file). */
export const MARKER_PATH = '.faibotic/open.json';
/** Phiên bản định dạng file đánh dấu. */
export const MARKER_VERSION = 1;

/** Nội dung file đánh dấu. */
export interface OpenMarker {
  readonly version: number;
  readonly repoId: string;
  /** `idle`: không có episode mở; `recording`: episode `episode` đang nhận khung; `saving`: đang ghi file. */
  readonly phase: 'idle' | 'recording' | 'saving';
  /** Chỉ số episode kế tiếp (idle) hoặc đang mở/đang lưu. */
  readonly episode: number;
  /** Mốc ghi (ms, đồng hồ tường). */
  readonly at: number;
}

/** `info.json` đã đọc (chỉ phần cần). */
export interface InfoJson {
  readonly codebase_version: string;
  readonly fps: number;
  readonly robot_type: string;
  readonly total_episodes: number;
  readonly total_frames: number;
  readonly total_tasks?: number;
  readonly features: Readonly<
    Record<
      string,
      {
        readonly dtype: string;
        readonly shape: readonly number[];
        readonly names: readonly string[] | null;
        readonly info?: Readonly<Record<string, unknown>>;
      }
    >
  >;
}

const decoder = new TextDecoder();
/** UTF-8 chặt cho file JSON của dataset: byte hỏng thì lỗi, không thay bằng U+FFFD. */
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();

async function readJson<T>(store: DatasetStore, path: string): Promise<T | null> {
  const raw = await store.read(path);
  if (raw === null) return null;
  try {
    return JSON.parse(strictUtf8.decode(raw)) as T;
  } catch (e) {
    throw new DatasetError('dataset.io', `${path} hỏng: ${String(e)}`, { reason: 'corrupt', path });
  }
}

/** Đọc `meta/info.json`; chưa có thì `null`. */
export function readInfo(store: DatasetStore): Promise<InfoJson | null> {
  return readJson<InfoJson>(store, INFO_PATH);
}

/** Đọc file đánh dấu; file hỏng (không thể với kho nguyên tử) coi như có đánh dấu không rõ episode. */
export async function readMarker(store: DatasetStore): Promise<OpenMarker | null> {
  const raw = await store.read(MARKER_PATH);
  if (raw === null) return null;
  try {
    const m = JSON.parse(decoder.decode(raw)) as OpenMarker;
    if (typeof m.episode === 'number' && typeof m.phase === 'string') return m;
  } catch {
    // rơi xuống dưới
  }
  return { version: MARKER_VERSION, repoId: '', phase: 'recording', episode: -1, at: 0 };
}

/** Ghi file đánh dấu. */
export function writeMarker(
  store: DatasetStore,
  m: Omit<OpenMarker, 'version' | 'at'>,
): Promise<void> {
  const body: OpenMarker = { version: MARKER_VERSION, ...m, at: Date.now() };
  return store.write(MARKER_PATH, encoder.encode(JSON.stringify(body)));
}

/** Khoá đặc trưng video theo thứ tự trong `info.json`. */
export function infoVideoKeys(info: InfoJson | null): string[] {
  if (info === null) return [];
  return Object.entries(info.features)
    .filter(([, f]) => f.dtype === 'video')
    .map(([k]) => k);
}

/** Codec video ghi trong `info.json`; `null` khi không có camera. */
export function infoCodec(info: InfoJson | null): VideoCodec | null {
  for (const k of infoVideoKeys(info)) {
    const c = info?.features[k]?.info?.['video.codec'];
    if (c === 'h264' || c === 'av1') return c;
  }
  return null;
}

/**
 * Mọi file dataset v3.0 trên kho (để upload, xuất), sắp xếp: chỉ file đúng bố cục v3.0 (`isV3Path`); bỏ
 * `.faibotic/`, file tạm và file lạ (`foreignFiles`).
 */
export async function datasetFiles(store: DatasetStore): Promise<string[]> {
  const [marker, info] = await Promise.all([readMarker(store), readInfo(store)]);
  const all = await store.list('');
  const foreign = new Set(foreignOf(all, marker, info?.total_episodes ?? 0));
  return all.filter((p) => isV3Path(p) && !foreign.has(p)).sort();
}

/**
 * File lạ trong thư mục dataset, không do writer này tạo: ngoài bố cục v3.0 (README, `.gitattributes`, `.cache/`…)
 * và, khi không có file đánh dấu, file theo tên v3 với chỉ số ≥ `total_episodes`. Khôi phục không bao giờ xoá
 * các file này, không đưa vào `datasetFiles` (không lên Hub); ghi tiếp khi có file v3 lạ chỉ số ≥ K bị từ chối.
 */
export async function foreignFiles(store: DatasetStore): Promise<string[]> {
  const [marker, info] = await Promise.all([readMarker(store), readInfo(store)]);
  return foreignOf(await store.list(''), marker, info?.total_episodes ?? 0);
}

function foreignOf(all: readonly string[], marker: OpenMarker | null, k: number): string[] {
  return all
    .filter((p) => {
      if (!isDatasetPath(p)) return false;
      if (!isV3Path(p)) return true;
      const n = fileOrdinal(p);
      return marker === null && n !== null && n >= k;
    })
    .sort();
}

/** Kết quả nội bộ: `DatasetRecovery` kèm `info.json` đã đọc. */
export interface RecoveredStore {
  readonly recovery: DatasetRecovery;
  readonly info: InfoJson | null;
  readonly marker: OpenMarker | null;
  /** File lạ còn giữ nguyên (`foreignFiles`). */
  readonly foreign: readonly string[];
}

/** Tuỳ chọn khôi phục. */
export interface RecoverOptions {
  /**
   * Có thì kiểm file của mọi episode đã chốt theo `meta/episodes` (đúng cả dataset Python nhiều episode một
   * file) và không bao giờ xoá file mà episode đã chốt trỏ tới. Không có thì chỉ kiểm `tasks.parquet`.
   */
  readonly decode?: ParquetDecode;
  /**
   * Có cùng `decode` thì cắt `tasks.parquet` về `total_tasks` của `info.json` khi lần ghi chết sau khi đã ghi
   * task mới của episode dở (writer ghi `tasks.parquet` trước `info.json`; task mới luôn nối vào cuối).
   */
  readonly encode?: ParquetEncode;
}

/** File mà các episode `< total_episodes` trỏ tới, theo các cột `<tiền tố>/chunk_index`, `<tiền tố>/file_index` của `meta/episodes`. */
export async function committedFiles(
  store: DatasetStore,
  decode: ParquetDecode,
  info: InfoJson,
): Promise<{ readonly files: Set<string>; readonly episodes: Set<number> }> {
  const k = info.total_episodes;
  const keys = infoVideoKeys(info);
  const files = new Set<string>();
  const episodes = new Set<number>();
  const num = (t: ReturnType<ParquetDecode>, col: string, i: number): number | null => {
    const c = t.getChild(col);
    if (c === null) return null;
    const v = c.at(i) as bigint | number | null;
    return v === null ? null : Number(v);
  };
  for (const p of await store.list('meta/episodes/')) {
    if (!p.endsWith('.parquet') || isTempPath(p)) continue;
    const raw = await store.read(p);
    if (raw === null) continue;
    const t = decodeFile(decode, raw, p);
    for (let i = 0; i < t.numRows; i++) {
      const ep = num(t, 'episode_index', i);
      if (ep === null || ep >= k) continue;
      episodes.add(ep);
      files.add(p);
      const at = (prefix: string): [number, number] | null => {
        const c = num(t, `${prefix}/chunk_index`, i);
        const f = num(t, `${prefix}/file_index`, i);
        return c === null || f === null ? null : [c, f];
      };
      const d = at('data');
      if (d !== null) files.add(dataPath(d[0], d[1]));
      const m = at('meta/episodes');
      if (m !== null) files.add(episodesPath(m[0], m[1]));
      for (const key of keys) {
        const v = at(`videos/${key}`);
        if (v !== null) files.add(videoPath(key, v[0], v[1]));
      }
    }
  }
  return { files, episodes };
}

/**
 * Khôi phục kho, bên gọi đã giữ khoá. Xoá file của episode chưa chốt và file tạm; giữ file đánh dấu (bên gọi
 * ghi lại hoặc xoá). Có đánh dấu (kho do writer này ghi) mà thiếu file của một episode đã chốt: `dataset.io`
 * (`reason = 'missing_files'`); file của episode tra theo `meta/episodes` khi có `opts.decode`.
 */
export async function recoverLocked(
  store: DatasetStore,
  opts: RecoverOptions = {},
): Promise<RecoveredStore> {
  const marker = await readMarker(store);
  const info = await readInfo(store);
  const k = info?.total_episodes ?? 0;
  const all = await store.list('');
  if (marker === null && k === 0) {
    const foreign = all.filter((p) => isDatasetPath(p) && p !== INFO_PATH);
    if (foreign.length > 0) {
      throw new DatasetError(
        'dataset.state',
        `kho có ${foreign.length} file dataset mà chưa có episode nào chốt trong meta/info.json và không có ` +
          'dấu ghi dở của writer: không tự xoá',
        { reason: 'unknown_layout', files: foreign.slice(0, 20).join(',') },
      );
    }
  }
  const remove = all.filter((p) => {
    if (isTempPath(p) || p.startsWith(SPOOL_DIR)) return true;
    if (p.startsWith(INTERNAL_DIR)) return false;
    // Không có đánh dấu: không file dataset nào là phần dở của writer này (xem đầu file).
    if (marker === null) return false;
    const n = fileOrdinal(p);
    if (n !== null) return n >= k;
    // Chưa chốt episode nào (chỉ tới đây khi có đánh dấu): tasks/stats của episode dở cũng bỏ.
    return k === 0 && (p === TASKS_PATH || p === STATS_PATH);
  });
  if (marker !== null && info !== null && k > 0) {
    const have = new Set(all);
    const missing: string[] = [];
    if (opts.decode !== undefined) {
      // File thật của từng episode đã chốt theo `meta/episodes` (dataset Python: nhiều episode một file).
      const refs = await committedFiles(store, opts.decode, info);
      for (let ep = 0; ep < k; ep++) if (!refs.episodes.has(ep)) missing.push(`episode ${ep}`);
      for (const p of refs.files) if (!have.has(p)) missing.push(p);
      // Không bao giờ xoá file mà một episode đã chốt trỏ tới.
      for (let i = remove.length - 1; i >= 0; i--)
        if (refs.files.has(remove[i] as string)) remove.splice(i, 1);
    }
    if (!have.has(TASKS_PATH)) missing.push(TASKS_PATH);
    if (missing.length > 0) {
      throw new DatasetError(
        'dataset.io',
        `dataset thiếu ${missing.length} file của episode đã chốt (${missing.slice(0, 3).join(', ')}…)`,
        { reason: 'missing_files', missing: missing.slice(0, 20).join(',') },
      );
    }
  }
  // Kiểm phần đã chốt trước khi xoá hay ghi file nào (EC.D): hỏng thì từ chối, kho giữ nguyên.
  if (info !== null && k > 0 && opts.decode !== undefined)
    await verifyDataset(store, opts.decode, { repairable: true });
  for (const p of remove) await store.remove(p);
  if (
    marker !== null &&
    info !== null &&
    k > 0 &&
    typeof info.total_tasks === 'number' &&
    opts.decode !== undefined &&
    opts.encode !== undefined
  ) {
    const tasks = await readTasks(store, opts.decode);
    if (tasks.length > info.total_tasks)
      await store.write(TASKS_PATH, opts.encode(tasksTable(tasks.slice(0, info.total_tasks))));
  }
  if (marker !== null && info !== null && k > 0 && opts.decode !== undefined) {
    const current = await readStats(store).catch(() => null);
    if (statsFrames(current) !== info.total_frames) {
      const eps = await readEpisodeStats(store, opts.decode, k);
      const rebuilt = eps === null ? null : foldStats(eps);
      if (rebuilt !== null) await store.write(STATS_PATH, encoder.encode(statsJson(rebuilt)));
    }
  }
  const lostEpisode =
    marker !== null && marker.phase !== 'idle' && (marker.episode >= k || marker.episode < 0)
      ? Math.max(marker.episode, k)
      : null;
  const recovered = marker !== null || remove.length > 0;
  const gone = new Set(remove);
  return {
    recovery: {
      state: recovered ? 'recovered' : k === 0 ? 'empty' : 'clean',
      episodes: k,
      frames: info?.total_frames ?? 0,
      lostEpisode,
      removed: remove.sort(),
    },
    info,
    marker,
    foreign: foreignOf(
      all.filter((p) => !gone.has(p)),
      marker,
      k,
    ),
  };
}

/** Khoá kho nếu kho có khoá. */
export async function lockStore(store: DatasetStore): Promise<DatasetStoreLock> {
  return store.lock === undefined ? { release: () => undefined } : store.lock();
}

/**
 * Khôi phục một dataset trên kho (nút "Khôi phục" ở màn Dataset, hoặc trước khi upload): giữ khoá, dọn
 * episode dở và file tạm, xoá file đánh dấu. Dataset đang có writer giữ khoá: `dataset.state` (`locked`).
 */
export async function recoverDataset(
  store: DatasetStore,
  opts: RecoverOptions = {},
): Promise<DatasetRecovery> {
  const lock = await lockStore(store);
  try {
    const r = await recoverLocked(store, opts);
    if (r.marker !== null) await store.remove(MARKER_PATH);
    return r.recovery;
  } finally {
    lock.release();
  }
}

/** Đọc danh sách task từ `meta/tasks.parquet` theo `task_index`. */
export async function readTasks(store: DatasetStore, decode: ParquetDecode): Promise<string[]> {
  const raw = await store.read(TASKS_PATH);
  if (raw === null) return [];
  const t = decodeFile(decode, raw, TASKS_PATH);
  const idx = t.getChild('task_index')?.toArray() as ArrayLike<bigint | number> | undefined;
  const names = t.getChild('task')?.toArray() as ArrayLike<string> | undefined;
  if (idx === undefined || names === undefined)
    throw new DatasetError('dataset.io', `${TASKS_PATH}: thiếu cột task/task_index`, {
      reason: 'corrupt',
      path: TASKS_PATH,
    });
  const out: string[] = [];
  for (let i = 0; i < names.length; i++) out[Number(idx[i])] = names[i] ?? '';
  for (let i = 0; i < out.length; i++)
    if (out[i] === undefined)
      throw new DatasetError('dataset.io', `${TASKS_PATH}: thiếu task_index ${i}`, {
        reason: 'corrupt',
        path: TASKS_PATH,
      });
  return out;
}

/** Danh sách episode đã chốt (từ `meta/episodes`), chỉ các episode `< total_episodes`. */
export async function readEpisodes(
  store: DatasetStore,
  decode: ParquetDecode,
  totalEpisodes: number,
): Promise<DatasetEpisodeInfo[]> {
  const out: DatasetEpisodeInfo[] = [];
  for (const p of await store.list('meta/episodes/')) {
    if (!p.endsWith('.parquet') || isTempPath(p)) continue;
    const raw = await store.read(p);
    if (raw === null) continue;
    const t = decodeFile(decode, raw, p);
    const idx = t.getChild('episode_index')?.toArray() as ArrayLike<bigint | number> | undefined;
    const len = t.getChild('length')?.toArray() as ArrayLike<bigint | number> | undefined;
    const tasks = t.getChild('tasks')?.toArray() as ArrayLike<ArrayLike<string>> | undefined;
    if (idx === undefined || len === undefined) continue;
    for (let i = 0; i < idx.length; i++) {
      const index = Number(idx[i]);
      if (index >= totalEpisodes) continue;
      out.push({ index, frames: Number(len[i]), tasks: Array.from(tasks?.[i] ?? []) });
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

/**
 * Tóm tắt một dataset (màn Dataset). `episodes` chỉ có khi truyền `decode`. Không khoá, không sửa kho:
 * `needsRecovery` khi còn file đánh dấu hoặc file tạm mà không writer nào giữ khoá.
 */
export async function summarizeDataset(
  store: DatasetStore,
  repoId: string,
  opts: { readonly decode?: ParquetDecode; readonly sizes?: ReadonlyMap<string, number> } = {},
): Promise<DatasetSummary> {
  const info = await readInfo(store);
  const all = await store.list('');
  let needsRecovery = all.some((p) => p === MARKER_PATH || isTempPath(p));
  if (needsRecovery && store.lock !== undefined) {
    try {
      (await store.lock()).release();
    } catch (e) {
      // Có writer đang giữ: dataset đang ghi, không phải crash.
      if (e instanceof DatasetError && e.code === 'dataset.state') needsRecovery = false;
      else throw e;
    }
  }
  const sizes =
    opts.sizes ??
    (await (store as { sizes?: () => Promise<Map<string, number>> }).sizes?.()) ??
    null;
  let bytes = 0;
  for (const p of all) {
    if (!isDatasetPath(p)) continue;
    bytes += sizes?.get(p) ?? (await store.read(p))?.byteLength ?? 0;
  }
  const total = info?.total_episodes ?? 0;
  return {
    repoId,
    fps: info?.fps ?? 0,
    robotType: info?.robot_type ?? '',
    totalEpisodes: total,
    totalFrames: info?.total_frames ?? 0,
    codec: infoCodec(info),
    bytes,
    needsRecovery,
    ...(opts.decode === undefined
      ? {}
      : { episodes: await readEpisodes(store, opts.decode, total) }),
  };
}
