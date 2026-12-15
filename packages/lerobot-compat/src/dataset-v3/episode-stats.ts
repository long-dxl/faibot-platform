// SPDX-License-Identifier: Apache-2.0
// Stats trong `meta/episodes` và `meta/stats.json` như LeRobot 0.6.1 (WP-304b).
//
// `LeRobotDatasetMetadata.save_episode` ghi stats của episode vào `meta/episodes` dạng cột phẳng
// `stats/<đặc trưng>/<min|max|mean|std|count|q01…>` (`flatten_dict`, mảng `.tolist()` → pyarrow suy kiểu: số thực
// `list<double>` lồng theo shape, `count` `list<int64>`), rồi `stats = aggregate_stats([stats, ep_stats])` và
// `write_stats`. Ghi tiếp dataset có sẵn: `stats` đọc từ `stats.json` (`load_stats`, float64).
import type { DatasetStore } from '@faibotic/contracts';
import { DatasetError } from './errors.ts';
import { STATS_PATH } from './layout.ts';
import { arrow, type ColumnInput, type ParquetDecode } from './parquet.ts';
import { aggregateStats, parseStatsJson, type DatasetStats, type StatArray } from './stats.ts';

/** Mảng phẳng → mảng lồng theo `shape` (như `ndarray.tolist()`). */
function nest(data: readonly number[], shape: readonly number[]): unknown {
  if (shape.length <= 1) return data.slice();
  const inner = shape.slice(1);
  const size = inner.reduce((a, b) => a * b, 1);
  const out: unknown[] = [];
  for (let i = 0; i < (shape[0] as number); i++)
    out.push(nest(data.slice(i * size, (i + 1) * size), inner));
  return out;
}

/** Các cột `stats/<khoá>/<thống kê>` của một hàng `meta/episodes`, theo thứ tự khoá như `flatten_dict`. */
export function episodeStatsColumns(stats: DatasetStats): ColumnInput[] {
  const cols: ColumnInput[] = [];
  for (const [key, fs] of Object.entries(stats)) {
    for (const [name, a] of Object.entries(fs)) {
      const col = `stats/${key}/${name}`;
      if (name === 'count') {
        cols.push({ name: col, values: [a.data.slice()], type: arrow.int64List() });
      } else {
        cols.push({
          name: col,
          values: [nest(a.data, a.shape)],
          type: arrow.doubleList(Math.max(1, a.shape.length)),
        });
      }
    }
  }
  return cols;
}

type Table = ReturnType<ParquetDecode>;

/** Làm phẳng giá trị một ô list lồng; trả dữ liệu và shape. */
function flatten(v: unknown): { data: number[]; shape: number[] } {
  const shape: number[] = [];
  let cur: unknown = v;
  while (cur !== null && typeof cur === 'object' && 'length' in cur) {
    const arr = cur as ArrayLike<unknown>;
    shape.push(arr.length);
    if (arr.length === 0) break;
    cur = arr[0];
  }
  const data: number[] = [];
  const walk = (x: unknown): void => {
    if (x !== null && typeof x === 'object' && 'length' in x) {
      const arr = x as ArrayLike<unknown>;
      for (let i = 0; i < arr.length; i++) walk(arr[i]);
    } else if (typeof x === 'bigint') data.push(Number(x));
    else data.push(x as number);
  };
  walk(v);
  return { data, shape };
}

/** Stats của hàng `row` trong bảng `meta/episodes`; `null` khi bảng không có cột `stats/…` nào hoặc ô rỗng. */
export function episodeStatsFromTable(t: Table, row: number): DatasetStats | null {
  const out: Record<string, Record<string, StatArray>> = {};
  for (const f of t.schema.fields) {
    if (!f.name.startsWith('stats/')) continue;
    const rest = f.name.slice('stats/'.length);
    const cut = rest.lastIndexOf('/');
    if (cut <= 0) continue;
    const key = rest.slice(0, cut);
    const name = rest.slice(cut + 1);
    const v: unknown = t.getChild(f.name)?.at(row);
    if (v === null || v === undefined) return null;
    const { data, shape } = flatten(v);
    (out[key] ??= {})[name] = {
      dtype: name === 'count' ? 'int64' : 'float64',
      shape: shape.length > 0 ? shape : [1],
      data,
    };
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Stats của các episode `0…k-1` đọc từ `meta/episodes`, theo chỉ số; `null` khi có episode thiếu stats (dataset
 * do writer trước WP-304b ghi).
 */
export async function readEpisodeStats(
  store: DatasetStore,
  decode: ParquetDecode,
  k: number,
): Promise<DatasetStats[] | null> {
  const found = new Map<number, DatasetStats>();
  for (const p of await store.list('meta/episodes/')) {
    if (!p.endsWith('.parquet')) continue;
    const raw = await store.read(p);
    if (raw === null) continue;
    let t: Table;
    try {
      t = decode(raw);
    } catch (e) {
      throw new DatasetError('dataset.io', `${p} hỏng: ${String(e)}`, { path: p });
    }
    const idx = t.getChild('episode_index');
    if (idx === null) continue;
    for (let i = 0; i < t.numRows; i++) {
      const ep = Number(idx.at(i) as bigint | number);
      if (ep >= k) continue;
      const s = episodeStatsFromTable(t, i);
      if (s === null) return null;
      found.set(ep, s);
    }
  }
  const out: DatasetStats[] = [];
  for (let ep = 0; ep < k; ep++) {
    const s = found.get(ep);
    if (s === undefined) return null;
    out.push(s);
  }
  return out;
}

/** Gộp dần như `save_episode`: `stats = aggregate_stats([stats, ep])`, episode đầu giữ nguyên. */
export function foldStats(list: readonly DatasetStats[]): DatasetStats | null {
  let acc: DatasetStats | null = null;
  for (const s of list) acc = acc === null ? s : aggregateStats([acc, s]);
  return acc;
}

/** Đọc `meta/stats.json`; chưa có thì `null`. */
export async function readStats(store: DatasetStore): Promise<DatasetStats | null> {
  const raw = await store.read(STATS_PATH);
  if (raw === null) return null;
  try {
    return parseStatsJson(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch (e) {
    throw new DatasetError('dataset.io', `${STATS_PATH} hỏng: ${String(e)}`, {
      reason: 'corrupt',
      path: STATS_PATH,
    });
  }
}

/** Số khung mà `stats.json` đã gộp: `count` của cột `index` (mọi khung đều có). */
export function statsFrames(stats: DatasetStats | null): number | null {
  const c = stats?.['index']?.['count']?.data[0];
  return typeof c === 'number' ? c : null;
}
