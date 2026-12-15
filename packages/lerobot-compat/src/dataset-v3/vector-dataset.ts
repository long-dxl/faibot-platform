// SPDX-License-Identifier: Apache-2.0
// Đọc lại dataset v3.0 có `action`/`observation.state` cố định số chiều (M1, M1 bản gọn), do writer này hay LeRobot
// Python ghi: kiểm `info.json` bằng hàm của quy ước, rồi lấy `action`, `observation.state` của từng episode từ parquet
// `data/`, theo `episode_index` và `frame_index` như `LeRobotDataset` (không phụ thuộc cách gộp file).
// Video không giải mã ở đây; trả đường dẫn mp4 của từng camera theo `meta/episodes`.
import type { DatasetStore } from '@faibotic/contracts';
import { DatasetError } from './errors.ts';
import { readStats } from './episode-stats.ts';
import { isTempPath, videoPath } from './layout.ts';
import { decodeFile, type ParquetDecode } from './parquet.ts';
import { readInfo, readTasks, type InfoJson } from './recovery.ts';
import { verifyDataset } from './verify.ts';
import type { DatasetStats } from './stats.ts';

/** Một episode đã đọc. */
export interface VectorEpisode {
  readonly index: number;
  readonly length: number;
  readonly task: string;
  /** `length × dim` số float32, hàng theo `frame_index`, cột theo `names` của quy ước. */
  readonly action: Float32Array;
  readonly state: Float32Array;
  /** Đường dẫn mp4 trong kho theo camera (`observation.images.<tên>`). */
  readonly videos: Readonly<Record<string, string>>;
}

/** Bố cục do hàm kiểm của quy ước trả về. */
export interface VectorLayout {
  readonly fps: number;
  readonly cameras: readonly { readonly name: string }[];
}

/** Dataset đã đọc. */
export type VectorDataset<L extends VectorLayout> = L & {
  readonly totalEpisodes: number;
  readonly totalFrames: number;
  readonly episodes: readonly VectorEpisode[];
  /** `meta/stats.json` (float64); chưa có thì `null`. */
  readonly stats: DatasetStats | null;
};

type Col = { at(i: number): unknown; length: number } | undefined;

const num = (x: unknown): number => (typeof x === 'bigint' ? Number(x) : (x as number));

/**
 * Đọc dataset trong `store` theo một quy ước: `check` nhận `info.json` (ném lỗi của quy ước nếu sai), `dim` là số
 * chiều của `action`/`observation.state` (số cố định, hoặc hàm của bố cục khi quy ước có nhiều cấu hình). Dataset hỏng
 * thì `DatasetError('dataset.io')`.
 */
export async function readVectorDataset<L extends VectorLayout>(
  store: DatasetStore,
  decode: ParquetDecode,
  check: (info: InfoJson) => L,
  dimOf: number | ((layout: L) => number),
): Promise<VectorDataset<L>> {
  const info = await readInfo(store);
  if (info === null) throw new DatasetError('dataset.io', 'thiếu meta/info.json');
  const layout = check(info);
  // Toàn vẹn cả dataset (số hàng, frame_index, mp4, stats) trước khi đọc giá trị.
  await verifyDataset(store, decode, { repairable: true });
  const dim = typeof dimOf === 'number' ? dimOf : dimOf(layout);
  const tasks = await readTasks(store, decode);
  const total = info.total_episodes;

  // meta/episodes: độ dài, chỉ số task (qua tên), file mp4.
  interface Ep {
    length: number;
    task: string;
    videos: Record<string, string>;
    action: Float32Array;
    state: Float32Array;
    filled: Uint8Array;
  }
  const eps = new Map<number, Ep>();
  for (const p of await store.list('meta/episodes/')) {
    if (!p.endsWith('.parquet') || isTempPath(p)) continue;
    const raw = await store.read(p);
    if (raw === null) continue;
    const t = decodeFile(decode, raw, p);
    const col = (name: string): Col => t.getChild(name) as Col;
    const idx = col('episode_index');
    const len = col('length');
    const tk = col('tasks');
    if (idx === undefined || len === undefined) {
      throw new DatasetError('dataset.io', `${p} thiếu cột episode_index/length`);
    }
    for (let i = 0; i < idx.length; i++) {
      const index = num(idx.at(i));
      if (index >= total) continue;
      if (eps.has(index))
        throw new DatasetError('dataset.io', `${p}: episode_index ${index} trùng`);
      const length = num(len.at(i));
      // Độ dài đọc từ file: kiểm trước khi cấp bộ nhớ (không quá tổng khung info.json đã chốt).
      // Episode rỗng không hợp lệ: LeRobot không ghi episode 0 khung.
      if (!Number.isSafeInteger(length) || length < 1 || length > info.total_frames) {
        throw new DatasetError(
          'dataset.io',
          `${p}: length ${length} của episode ${index} không hợp lệ`,
        );
      }
      const videos: Record<string, string> = {};
      for (const c of layout.cameras) {
        const key = `observation.images.${c.name}`;
        const ci = col(`videos/${key}/chunk_index`);
        const fi = col(`videos/${key}/file_index`);
        if (ci === undefined || fi === undefined) {
          throw new DatasetError('dataset.io', `${p} thiếu cột videos/${key}`);
        }
        videos[key] = videoPath(key, num(ci.at(i)), num(fi.at(i)));
      }
      const names = tk?.at(i) as ArrayLike<string> | undefined;
      eps.set(index, {
        length,
        task: names?.[0] ?? '',
        videos,
        action: new Float32Array(length * dim),
        state: new Float32Array(length * dim),
        filled: new Uint8Array(length),
      });
    }
  }
  for (let e = 0; e < total; e++) {
    if (!eps.has(e)) throw new DatasetError('dataset.io', `meta/episodes thiếu episode ${e}`);
  }

  // data/: mọi hàng của các episode đã chốt.
  let rows = 0;
  for (const p of await store.list('data/')) {
    if (!p.endsWith('.parquet') || isTempPath(p)) continue;
    const raw = await store.read(p);
    if (raw === null) continue;
    const t = decodeFile(decode, raw, p);
    const col = (name: string): Col => t.getChild(name) as Col;
    const ei = col('episode_index');
    const fi = col('frame_index');
    const ti = col('task_index');
    const a = col('action');
    const s = col('observation.state');
    if (ei === undefined || fi === undefined || a === undefined || s === undefined) {
      throw new DatasetError('dataset.io', `${p} thiếu cột action/observation.state/chỉ số`);
    }
    for (let i = 0; i < ei.length; i++) {
      const ep = eps.get(num(ei.at(i)));
      if (ep === undefined) continue;
      const f = num(fi.at(i));
      if (!(f >= 0 && f < ep.length) || ep.filled[f] === 1) {
        throw new DatasetError('dataset.io', `${p}: frame_index ${f} lệch hoặc trùng`);
      }
      const av = a.at(i) as Float32Array | null;
      const sv = s.at(i) as Float32Array | null;
      if (av === null || sv === null || av === undefined || sv === undefined) {
        throw new DatasetError('dataset.io', `${p}: hàng ${i} có action/observation.state rỗng`);
      }
      if (av.length !== dim || sv.length !== dim) {
        throw new DatasetError('dataset.io', `${p}: hàng ${i} không đủ ${dim} số`);
      }
      for (let k = 0; k < dim; k++) {
        if (!Number.isFinite(av[k]) || !Number.isFinite(sv[k])) {
          throw new DatasetError('dataset.io', `${p}: hàng ${i} có số không hữu hạn (NaN/Inf)`);
        }
      }
      ep.action.set(av, f * dim);
      ep.state.set(sv, f * dim);
      ep.filled[f] = 1;
      if (ti !== undefined && ep.task === '') ep.task = tasks[num(ti.at(i))] ?? '';
      rows += 1;
    }
  }
  const episodes: VectorEpisode[] = [];
  for (let e = 0; e < total; e++) {
    const ep = eps.get(e) as Ep;
    if (ep.filled.includes(0))
      throw new DatasetError('dataset.io', `data/: episode ${e} thiếu khung`, { path: 'data/' });
    episodes.push({
      index: e,
      length: ep.length,
      task: ep.task,
      action: ep.action,
      state: ep.state,
      videos: ep.videos,
    });
  }
  if (rows !== info.total_frames) {
    throw new DatasetError(
      'dataset.io',
      `meta/info.json: data có ${rows} khung, total_frames ${info.total_frames}`,
      { path: 'meta/info.json' },
    );
  }
  return {
    ...layout,
    totalEpisodes: total,
    totalFrames: info.total_frames,
    episodes,
    stats: await readStats(store),
  };
}
