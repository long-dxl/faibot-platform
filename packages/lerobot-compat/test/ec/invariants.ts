// SPDX-License-Identifier: Apache-2.0
// Bộ kiểm dữ liệu dùng chung cho ca EC.P và EC.D (EDGE-CASES mục 3.2), gọi sau khi chèn lỗi và mở lại kho:
// 1. nội dung episode đã chốt không đổi (so cột parquet đã giải mã, không so byte file);
// 2. số episode đúng (`total_episodes` = K);
// 3. episode dở có dấu trước khôi phục; sau khôi phục không còn file tạm hay file đánh dấu;
// 4. ca bị từ chối: băm toàn bộ kho trước và sau trùng nhau.
// Bất biến 5 (nạp bằng LeRobotDataset 0.6.1) chạy ở pytest đêm, không ở đây.
/// <reference types="node" />
import { createHash } from 'node:crypto';
import type { DatasetStore } from '@faibotic/contracts';
import * as datasetV3 from '../../src/dataset-v3/index.ts';
import { fakePixels } from '../fake-pixels.ts';
import { fakeMp4 } from '../fake-mp4.ts';

type Decode = datasetV3.ParquetDecode;

/** Cột của bảng `data/` dùng để so nội dung episode. */
export const EPISODE_COLUMNS = [
  'action',
  'observation.state',
  'timestamp',
  'frame_index',
  'episode_index',
  'index',
  'task_index',
] as const;

const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

/** Băm từng file của kho (mọi file, kể cả `.faibotic/`), theo đường dẫn. Bất biến 4. */
export async function storeDigest(store: DatasetStore): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const p of (await store.list('')).sort()) {
    const b = await store.read(p);
    out.set(p, b === null ? 'null' : sha(b));
  }
  return out;
}

/** Khác biệt giữa hai bản băm kho: file thêm, mất, đổi nội dung. Rỗng = trùng. */
export function digestDiff(a: Map<string, string>, b: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [p, h] of a) {
    if (!b.has(p)) out.push(`mất ${p}`);
    else if (b.get(p) !== h) out.push(`đổi ${p}`);
  }
  for (const p of b.keys()) if (!a.has(p)) out.push(`thêm ${p}`);
  return out;
}

/** Giá trị một ô Arrow thành dạng JSON ổn định (vector → mảng số, bigint → chuỗi). */
function cell(v: unknown): unknown {
  if (typeof v === 'bigint') return `${v}n`;
  if (v !== null && typeof v === 'object') {
    const t = v as { toArray?: () => ArrayLike<unknown> };
    if (typeof t.toArray === 'function') return Array.from(t.toArray(), cell);
    if (ArrayBuffer.isView(v)) return Array.from(v as unknown as ArrayLike<number>);
  }
  return v;
}

/** Ảnh chụp nội dung các episode đã chốt. */
export interface CommittedSnapshot {
  readonly totalEpisodes: number;
  readonly totalFrames: number;
  /** Băm nội dung từng episode đã chốt (theo `EPISODE_COLUMNS`), theo chỉ số. */
  readonly episodes: ReadonlyMap<number, string>;
  /** Độ dài từng episode theo `meta/episodes`. */
  readonly lengths: ReadonlyMap<number, number>;
}

/** Chụp nội dung các episode đã chốt (chỉ số < `total_episodes`). Bất biến 1, 2. */
export async function snapshotCommitted(
  store: DatasetStore,
  decode: Decode,
): Promise<CommittedSnapshot> {
  const info = await datasetV3.readInfo(store);
  const k = info?.total_episodes ?? 0;
  const rows = new Map<number, unknown[]>();
  for (const p of (await store.list('data/')).sort()) {
    if (!p.endsWith('.parquet') || datasetV3.isTempPath(p)) continue;
    const raw = await store.read(p);
    if (raw === null) continue;
    const t = decode(raw);
    const ep = t.getChild('episode_index');
    if (!ep) continue;
    const cols = EPISODE_COLUMNS.map((c) => [c, t.getChild(c)] as const);
    for (let i = 0; i < t.numRows; i++) {
      const e = Number(ep.get(i));
      if (e >= k) continue;
      const row = Object.fromEntries(cols.map(([c, v]) => [c, v ? cell(v.get(i)) : null]));
      let list = rows.get(e);
      if (!list) rows.set(e, (list = []));
      list.push(row);
    }
  }
  const episodes = new Map<number, string>();
  for (const [e, list] of rows) episodes.set(e, sha(JSON.stringify(list)));
  const lengths = new Map(
    (await datasetV3.readEpisodes(store, decode, k)).map((x) => [x.index, x.frames]),
  );
  return { totalEpisodes: k, totalFrames: info?.total_frames ?? 0, episodes, lengths };
}

/** Vi phạm bất biến 1 và 2 giữa ảnh chụp trước lỗi (`before`) và sau khi mở lại (`after`). */
export function committedDiff(before: CommittedSnapshot, after: CommittedSnapshot): string[] {
  const v: string[] = [];
  if (after.totalEpisodes !== before.totalEpisodes)
    v.push(`total_episodes ${after.totalEpisodes}, mong đợi ${before.totalEpisodes}`);
  for (const [e, h] of before.episodes) {
    const g = after.episodes.get(e);
    if (g === undefined) v.push(`mất episode ${e}`);
    else if (g !== h) v.push(`episode ${e} đổi nội dung`);
    if (after.lengths.get(e) !== before.lengths.get(e))
      v.push(`episode ${e} dài ${after.lengths.get(e)}, mong đợi ${before.lengths.get(e)}`);
  }
  return v;
}

/** Bất biến 3: trạng thái dấu ghi dở và file tạm. */
export async function markerState(
  store: DatasetStore,
): Promise<{ marker: datasetV3.OpenMarker | null; temp: string[] }> {
  const all = await store.list('');
  return {
    marker: await datasetV3.readMarker(store),
    temp: all.filter((p) => datasetV3.isTempPath(p) || p.startsWith('.faibotic/frames/')),
  };
}

/** Bộ mã hoá video giả cho test Node: mp4 cấu trúc thật (`fakeMp4`), nhãn `mp4:<rộng>x<cao>:<số khung>`. */
export const fakeVideo: datasetV3.VideoBackend = {
  supported: () => Promise.resolve(true),
  open: (cfg) => {
    let n = 0;
    return {
      encode: () => void (n += 1),
      queue: 0,
      bytes: 0,
      fullRange: false,
      error: null,
      finish: () => fakeMp4(cfg, n, `mp4:${cfg.width}x${cfg.height}:${n}`),
      abort: () => undefined,
    };
  },
  pixels: fakePixels,
};
