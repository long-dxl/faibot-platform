// SPDX-License-Identifier: Apache-2.0
// Thống kê dataset như `lerobot/datasets/compute_stats.py` v0.6.1 (WP-304a, T3.3): `compute_episode_stats`,
// `aggregate_stats`, `sample_indices`, `auto_downsample_height_width`, và `stats.json` như `write_stats`.
//
// Tái hiện cả số học của NumPy 2.x để lệch nhỏ hơn nhiều so với ngưỡng 1e-4:
// - dữ liệu float32 (và bool) tính bằng float32, mọi kiểu khác bằng float64 (`np.result_type(dtype, float32)`);
// - tổng theo trục 0: cộng tuần tự từng hàng khi mỗi hàng có hơn một phần tử; cộng theo cặp (pairwise, khối
//   128, gộp 8) khi mỗi hàng có một phần tử, đúng cách `np.add.reduce` chọn vòng lặp trong;
// - phân vị lấy từ histogram 5000 ngăn có mép tính bằng `np.linspace` ở cùng độ chính xác với dữ liệu;
// - `aggregate_stats`: `std ** 2` ở kiểu gốc của từng thống kê, phần còn lại float64.
//
// Ảnh: bên gọi đưa các khung đã lấy mẫu theo `sampleIndices(độ dài episode)` (uint8, HWC). Đường mã hoá
// streaming (`--dataset.streaming_encoding=true`, mặc định tắt ở 0.6.1) tính trên mọi khung, không làm ở đây.

import { DatasetError } from './errors.ts';

/** Phân vị mặc định (`DEFAULT_QUANTILES`). */
export const DEFAULT_QUANTILES = [0.01, 0.1, 0.5, 0.9, 0.99] as const;
const NUM_QUANTILE_BINS = 5000;

/** Kiểu số của một thống kê (dtype của mảng NumPy tương ứng). */
export type StatDtype = 'float32' | 'float64' | 'int64';

/** Một mảng thống kê: dữ liệu phẳng theo thứ tự C và `shape` như NumPy. */
export interface StatArray {
  readonly dtype: StatDtype;
  readonly shape: readonly number[];
  readonly data: readonly number[];
}

/** Thống kê một đặc trưng: `min`, `max`, `mean`, `std`, `count`, `q01`… theo đúng thứ tự khoá của LeRobot. */
export type FeatureStats = Readonly<Record<string, StatArray>>;

/** Thống kê cả dataset hoặc một episode, theo tên đặc trưng. */
export type DatasetStats = Readonly<Record<string, FeatureStats>>;

/** Cột số của một episode: `rows` hàng × `dim` phần tử, xếp theo hàng. */
export interface VectorColumn {
  readonly kind: 'vector';
  readonly dtype: 'float32' | 'float64' | 'int64' | 'int32' | 'bool';
  readonly rows: number;
  readonly dim: number;
  readonly data: ArrayLike<number>;
}

/** Ảnh uint8 xếp HWC. */
export interface ImageU8 {
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  readonly data: Uint8Array;
}

/** Các khung ảnh đã lấy mẫu của một episode (`sampleIndices`), theo đúng thứ tự chỉ số. */
export interface ImageColumn {
  readonly kind: 'image';
  readonly frames: readonly ImageU8[];
  /** Ảnh độ sâu (`info.is_depth_map`): không chia 255. */
  readonly depth?: boolean;
}

export type EpisodeColumn = VectorColumn | ImageColumn;

const f32 = Math.fround;
const id = (x: number): number => x;
type Round = (x: number) => number;

function quantileKey(q: number): string {
  return `q${String(Math.trunc(q * 100)).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------------- lấy mẫu ảnh

/** `estimate_num_samples`. */
export function estimateNumSamples(
  datasetLen: number,
  minNumSamples = 100,
  maxNumSamples = 10_000,
  power = 0.75,
): number {
  const lo = datasetLen < minNumSamples ? datasetLen : minNumSamples;
  return Math.max(lo, Math.min(Math.trunc(datasetLen ** power), maxNumSamples));
}

/** `sample_indices`: chỉ số khung dùng tính thống kê ảnh của một episode dài `dataLen`. */
export function sampleIndices(dataLen: number): number[] {
  const n = estimateNumSamples(dataLen);
  return linspace64(0, dataLen - 1, n).map(roundHalfEven);
}

/** `np.linspace` float64 (không cần khớp từng bit: chỉ dùng để chọn chỉ số rồi làm tròn). */
function linspace64(start: number, stop: number, num: number): number[] {
  if (num <= 0) return [];
  if (num === 1) return [start];
  const div = num - 1;
  const step = (stop - start) / div;
  const out: number[] = [];
  for (let i = 0; i < num; i++)
    out.push(step === 0 ? (i / div) * (stop - start) + start : i * step + start);
  out[num - 1] = stop;
  return out;
}

/** `np.round`: làm tròn nửa về số chẵn. */
function roundHalfEven(x: number): number {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

/** `auto_downsample_height_width`: ảnh có cạnh ≥ 300 thì lấy cách đều theo hệ số nguyên. */
export function autoDownsample(img: ImageU8, targetSize = 150, maxSizeThreshold = 300): ImageU8 {
  const { width, height, channels } = img;
  if (Math.max(width, height) < maxSizeThreshold) return img;
  const factor = width > height ? Math.trunc(width / targetSize) : Math.trunc(height / targetSize);
  const w2 = Math.ceil(width / factor);
  const h2 = Math.ceil(height / factor);
  const out = new Uint8Array(w2 * h2 * channels);
  let o = 0;
  for (let y = 0; y < height; y += factor) {
    for (let x = 0; x < width; x += factor) {
      const p = (y * width + x) * channels;
      for (let c = 0; c < channels; c++) out[o++] = img.data[p + c] ?? 0;
    }
  }
  return { width: w2, height: h2, channels, data: out };
}

// ---------------------------------------------------------------------------------- số học NumPy

/** `pairwise_sum` của NumPy (khối 128, gộp 8) trên `v[off..off+n)`, cách nhau `stride`. */
function pairwiseSum(
  v: ArrayLike<number>,
  off: number,
  n: number,
  stride: number,
  r: Round,
): number {
  if (n < 8) {
    let res = -0;
    for (let i = 0; i < n; i++) res = r(res + (v[off + i * stride] as number));
    return res;
  }
  if (n <= 128) {
    const acc: number[] = [];
    for (let j = 0; j < 8; j++) acc.push(v[off + j * stride] as number);
    const end = n - (n % 8);
    for (let i = 8; i < end; i += 8) {
      for (let j = 0; j < 8; j++)
        acc[j] = r((acc[j] as number) + (v[off + (i + j) * stride] as number));
    }
    const a = acc as [number, number, number, number, number, number, number, number];
    let res = r(r(r(a[0] + a[1]) + r(a[2] + a[3])) + r(r(a[4] + a[5]) + r(a[6] + a[7])));
    for (let i = end; i < n; i++) res = r(res + (v[off + i * stride] as number));
    return res;
  }
  let n2 = Math.trunc(n / 2);
  n2 -= n2 % 8;
  return r(
    pairwiseSum(v, off, n2, stride, r) + pairwiseSum(v, off + n2 * stride, n - n2, stride, r),
  );
}

/** Tổng theo trục 0 của ma trận `rows × dim` (xếp theo hàng) như `np.add.reduce(axis=0)`. */
function sumAxis0(v: ArrayLike<number>, rows: number, dim: number, r: Round): number[] {
  if (dim === 1) return [pairwiseSum(v, 0, rows, 1, r)];
  const acc: number[] = [];
  for (let j = 0; j < dim; j++) acc.push(v[j] as number);
  for (let i = 1; i < rows; i++) {
    const base = i * dim;
    for (let j = 0; j < dim; j++) acc[j] = r((acc[j] as number) + (v[base + j] as number));
  }
  return acc;
}

/** Mép ngăn histogram: `np.linspace(lo, hi, bins + 1)` ở độ chính xác `r`, với `lo`, `hi` đã làm tròn. */
function binEdges(lo: number, hi: number, bins: number, r: Round): Float64Array {
  const num = bins + 1;
  const div = num - 1;
  const delta = r(hi - lo);
  const step = r(delta / div);
  const y = new Float64Array(num);
  for (let i = 0; i < num; i++) {
    y[i] = step === 0 ? r(r(r(i / div) * delta) + lo) : r(r(i * step) + lo);
  }
  y[num - 1] = hi;
  return y;
}

/** Chỉ số đầu tiên có `a[i] > x` (`searchsorted(side='right')`). */
function upperBound(a: Float64Array, x: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((a[mid] as number) <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Ngăn của `x` như `np.histogram` với mép tường minh (ngăn cuối lấy cả mép phải). */
function binOf(edges: Float64Array, x: number): number {
  const nb = edges.length - 1;
  if (x === edges[nb]) return nb - 1;
  return Math.min(nb - 1, upperBound(edges, x) - 1);
}

/** `RunningQuantileStats._compute_single_quantile` (kết quả float64). */
function singleQuantile(
  cumsum: Float64Array,
  edges: Float64Array,
  target: number,
  r: Round,
): number {
  // searchsorted(side='left'): phần tử đầu tiên ≥ target.
  let lo = 0;
  let hi = cumsum.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((cumsum[mid] as number) < target) lo = mid + 1;
    else hi = mid;
  }
  const idx = lo;
  if (idx === 0) return edges[0] as number;
  if (idx >= cumsum.length) return edges[edges.length - 1] as number;
  const before = cumsum[idx - 1] as number;
  const inBin = (cumsum[idx] as number) - before;
  if (inBin === 0) return edges[idx] as number;
  const fraction = (target - before) / inBin;
  return (edges[idx] as number) + fraction * r((edges[idx + 1] as number) - (edges[idx] as number));
}

/**
 * `get_feature_stats` trên ma trận `rows × dim` đã ở dạng hai chiều (`_prepare_array_for_stats`).
 * `counts`: nếu có, `counts[k]` là số lần giá trị `k` xuất hiện ở mỗi cột (đường nhanh cho uint8).
 */
function featureStats(
  v: ArrayLike<number>,
  rows: number,
  dim: number,
  sampleCount: number,
  dtype: 'float32' | 'float64',
  quantiles: readonly number[],
): Record<string, number[]> & { count: number[] } {
  const r: Round = dtype === 'float32' ? f32 : id;
  if (rows < 2) {
    // `_compute_basic_stats`: một hàng, std = 0, phân vị = mean.
    const row = Array.from({ length: dim }, (_, j) => (rows === 1 ? (v[j] as number) : Number.NaN));
    const out: Record<string, number[]> & { count: number[] } = {
      min: row.slice(),
      max: row.slice(),
      mean: row.slice(),
      std: row.map(() => 0),
      count: [sampleCount],
    };
    for (const q of quantiles) out[quantileKey(q)] = row.slice();
    return out;
  }
  const min = new Array<number>(dim).fill(Infinity);
  const max = new Array<number>(dim).fill(-Infinity);
  const sq = new Float64Array(rows * dim);
  for (let i = 0; i < rows * dim; i++) {
    const x = v[i] as number;
    const j = i % dim;
    if (x < (min[j] as number)) min[j] = x;
    if (x > (max[j] as number)) max[j] = x;
    sq[i] = r(x * x);
  }
  const mean = sumAxis0(v, rows, dim, r).map((s) => r(s / rows));
  const meanSq = sumAxis0(sq, rows, dim, r).map((s) => r(s / rows));
  const std = mean.map((m, j) => r(Math.sqrt(Math.max(0, r((meanSq[j] as number) - r(m * m))))));
  const out: Record<string, number[]> & { count: number[] } = {
    min,
    max,
    mean,
    std,
    count: [sampleCount],
  };
  const qv = quantiles.map(() => new Array<number>(dim));
  // 1e-10 là số Python "yếu": NumPy đổi sang kiểu của dữ liệu trước khi trừ.
  const pad = r(1e-10);
  for (let j = 0; j < dim; j++) {
    const edges = binEdges(
      r((min[j] as number) - pad),
      r((max[j] as number) + pad),
      NUM_QUANTILE_BINS,
      r,
    );
    const hist = new Float64Array(NUM_QUANTILE_BINS);
    for (let i = 0; i < rows; i++) {
      const b = binOf(edges, v[i * dim + j] as number);
      hist[b] = (hist[b] as number) + 1;
    }
    const cumsum = new Float64Array(NUM_QUANTILE_BINS);
    let acc = 0;
    for (let b = 0; b < NUM_QUANTILE_BINS; b++) cumsum[b] = acc += hist[b] as number;
    quantiles.forEach((q, k) => {
      (qv[k] as number[])[j] = singleQuantile(cumsum, edges, q * rows, r);
    });
  }
  quantiles.forEach((q, k) => {
    out[quantileKey(q)] = qv[k] as number[];
  });
  return out;
}

function precisionOf(dtype: VectorColumn['dtype']): 'float32' | 'float64' {
  return dtype === 'float32' || dtype === 'bool' ? 'float32' : 'float64';
}

function toStats(
  raw: Record<string, number[]>,
  shape: readonly number[],
  dtype: 'float32' | 'float64',
): FeatureStats {
  const out: Record<string, StatArray> = {};
  for (const [k, data] of Object.entries(raw)) {
    if (k === 'count') out[k] = { dtype: 'int64', shape: [1], data };
    else out[k] = { dtype: k.startsWith('q') ? 'float64' : dtype, shape, data };
  }
  return out;
}

/** Thống kê một cột số (`compute_episode_stats` nhánh không phải ảnh). */
export function computeVectorStats(
  col: VectorColumn,
  quantiles: readonly number[] = DEFAULT_QUANTILES,
): FeatureStats {
  if (col.data.length !== col.rows * col.dim)
    throw new RangeError('computeVectorStats: sai độ dài');
  const dtype = precisionOf(col.dtype);
  const r: Round = dtype === 'float32' ? f32 : id;
  const v = r === f32 ? Float32Array.from(col.data) : Float64Array.from(col.data);
  return toStats(featureStats(v, col.rows, col.dim, col.rows, dtype, quantiles), [col.dim], dtype);
}

/**
 * Thống kê ảnh tính dần từng khung, theo đúng thứ tự khung (WP-304b): `get_feature_stats` trên
 * `(S·H·W, C)` uint8 với C > 1 chỉ cần tổng float32 cộng tuần tự từng hàng (giữ được qua từng khung), min,
 * max và histogram 256 giá trị mỗi kênh (ngăn phân vị của mỗi giá trị chỉ phụ thuộc min, max). Bộ nhớ không
 * phụ thuộc số khung; kết quả trùng từng bit với cách tính trên cả mảng. C = 1 (cộng theo cặp trên cả mảng)
 * thì giữ các khung tới `result`.
 */
export class ImageStatsAccumulator {
  private readonly sum: Float32Array;
  private readonly sq: Float32Array;
  private readonly hist: Uint32Array;
  private readonly kept: ImageU8[] = [];
  private rows = 0;
  private frames = 0;
  private dims: readonly [number, number] | null = null;

  readonly channels: number;

  constructor(channels: number) {
    this.channels = channels;
    if (!Number.isInteger(channels) || channels < 1)
      throw new RangeError('ImageStatsAccumulator: số kênh');
    this.sum = new Float32Array(channels);
    this.sq = new Float32Array(channels);
    this.hist = new Uint32Array(channels * 256);
  }

  /** Số khung đã thêm. */
  get count(): number {
    return this.frames;
  }

  /**
   * Bộ tích luỹ dựng từ histogram 256 giá trị mỗi kênh (`hist[c·256 + v]`) gộp của `frames` khung (WP-304b vòng
   * 5, stats ảnh xấp xỉ): tổng tính chính xác từ histogram rồi làm tròn float32, không theo thứ tự cộng float32
   * của NumPy; min, max, phân vị đúng như tính trên cùng các điểm ảnh.
   */
  static fromHistogram(
    hist: ArrayLike<number>,
    channels: number,
    frames: number,
  ): ImageStatsAccumulator {
    const acc = new ImageStatsAccumulator(channels);
    let rows = 0;
    for (let v = 0; v < 256; v++) rows += hist[v] as number;
    for (let j = 0; j < channels; j++) {
      let s1 = 0;
      let s2 = 0;
      for (let v = 0; v < 256; v++) {
        const n = hist[j * 256 + v] as number;
        acc.hist[j * 256 + v] = n;
        s1 += n * v;
        s2 += n * v * v;
      }
      acc.sum[j] = s1;
      acc.sq[j] = s2;
    }
    acc.rows = rows;
    acc.frames = frames;
    acc.dims = [0, 0];
    return acc;
  }

  /** Thêm một khung đã thu nhỏ (`autoDownsample`), HWC uint8, cùng cỡ với các khung trước. */
  add(img: ImageU8): void {
    const c = this.channels;
    if (img.channels !== c) throw new RangeError('ImageStatsAccumulator: sai số kênh');
    if (this.dims === null) this.dims = [img.width, img.height];
    else if (this.dims[0] !== img.width || this.dims[1] !== img.height)
      throw new RangeError('computeImageStats: các khung khác cỡ');
    const px = img.width * img.height;
    if (img.data.length !== px * c) throw new RangeError('computeImageStats: sai độ dài');
    this.frames += 1;
    this.rows += px;
    // Giữ khung đầu cho nhánh một hàng (`_compute_basic_stats`), mọi khung khi C = 1.
    if (c === 1 || this.frames === 1) this.kept.push(img);
    if (c === 1) return;
    const d = img.data;
    const { sum, sq, hist } = this;
    // Làm tròn về float32 sau mỗi phép cộng: đúng `np.add.reduce` float32 tuần tự (tổng chính xác của hai
    // số float32 nằm gọn trong float64, nên `fround` một lần là đúng phép cộng float32).
    for (let j = 0; j < c; j++) {
      let s = sum[j] as number;
      let q = sq[j] as number;
      const base = j * 256;
      for (let o = j; o < d.length; o += c) {
        const v = d[o] as number;
        s = f32(s + v);
        q = f32(q + v * v);
        hist[base + v] = (hist[base + v] as number) + 1;
      }
      sum[j] = s;
      sq[j] = q;
    }
  }

  /** Thống kê như `computeImageStats` (shape `[C, 1, 1]`, chia 255 trừ ảnh độ sâu). */
  result(depth = false, quantiles: readonly number[] = DEFAULT_QUANTILES): FeatureStats {
    if (this.frames === 0) throw new RangeError('computeImageStats: không có khung');
    const c = this.channels;
    let raw: Record<string, number[]>;
    if ((c === 1 || this.rows < 2) && this.kept.length > 0) {
      const flat = new Float32Array(this.rows * c);
      let o = 0;
      for (const f of this.kept) {
        flat.set(f.data, o);
        o += f.data.length;
      }
      raw = featureStats(flat, this.rows, c, this.frames, 'float32', quantiles);
    } else {
      raw = this.fromHistogram(quantiles);
    }
    const norm = depth ? 1 : 255;
    const scaled: Record<string, number[]> = {};
    for (const [k, vals] of Object.entries(raw)) {
      if (k === 'count') scaled[k] = vals;
      else if (k.startsWith('q')) scaled[k] = vals.map((x) => x / norm);
      else scaled[k] = vals.map((x) => f32(x / norm));
    }
    return toStats(scaled, [c, 1, 1], 'float32');
  }

  private fromHistogram(quantiles: readonly number[]): Record<string, number[]> {
    const c = this.channels;
    const rows = this.rows;
    const min: number[] = [];
    const max: number[] = [];
    for (let j = 0; j < c; j++) {
      let lo = 0;
      while ((this.hist[j * 256 + lo] as number) === 0) lo++;
      let hi = 255;
      while ((this.hist[j * 256 + hi] as number) === 0) hi--;
      min.push(lo);
      max.push(hi);
    }
    let sum: ArrayLike<number> = this.sum;
    let sumSq: ArrayLike<number> = this.sq;
    const one = this.kept[0];
    if (this.frames === 1 && one !== undefined) {
      // Một khung: `transpose(0, 2, 3, 1).reshape(-1, C)` là view (không chép), mỗi kênh liền nhau theo trục 0,
      // nên NumPy cộng theo cặp trên từng kênh thay vì cộng tuần tự từng hàng.
      const sq = Float32Array.from(one.data, (x) => x * x);
      sum = Array.from({ length: c }, (_, j) => pairwiseSum(one.data, j, rows, c, f32));
      sumSq = Array.from({ length: c }, (_, j) => pairwiseSum(sq, j, rows, c, f32));
    }
    const mean = Array.from(sum, (s) => f32(s / rows));
    const meanSq = Array.from(sumSq, (s) => f32(s / rows));
    const std = mean.map((m, j) =>
      f32(Math.sqrt(Math.max(0, f32((meanSq[j] as number) - f32(m * m))))),
    );
    const out: Record<string, number[]> = { min, max, mean, std, count: [this.frames] };
    const qv = quantiles.map(() => new Array<number>(c));
    const pad = f32(1e-10);
    for (let j = 0; j < c; j++) {
      const edges = binEdges(
        f32((min[j] as number) - pad),
        f32((max[j] as number) + pad),
        NUM_QUANTILE_BINS,
        f32,
      );
      const h = new Float64Array(NUM_QUANTILE_BINS);
      for (let v = min[j] as number; v <= (max[j] as number); v++) {
        const n = this.hist[j * 256 + v] as number;
        if (n === 0) continue;
        const b = binOf(edges, v);
        h[b] = (h[b] as number) + n;
      }
      const cumsum = new Float64Array(NUM_QUANTILE_BINS);
      let acc = 0;
      for (let b = 0; b < NUM_QUANTILE_BINS; b++) cumsum[b] = acc += h[b] as number;
      quantiles.forEach((q, k) => {
        (qv[k] as number[])[j] = singleQuantile(cumsum, edges, q * rows, f32);
      });
    }
    quantiles.forEach((q, k) => {
      out[quantileKey(q)] = qv[k] as number[];
    });
    return out;
  }
}

/** Thống kê ảnh (`compute_episode_stats` nhánh ảnh/video): theo kênh, shape `[C, 1, 1]`, chia 255. */
export function computeImageStats(
  col: ImageColumn,
  quantiles: readonly number[] = DEFAULT_QUANTILES,
): FeatureStats {
  const first = col.frames[0];
  if (first === undefined) throw new RangeError('computeImageStats: không có khung');
  const acc = new ImageStatsAccumulator(first.channels);
  for (const f of col.frames) acc.add(autoDownsample(f));
  return acc.result(col.depth === true, quantiles);
}

/** `compute_episode_stats`: mọi cột của một episode (thứ tự khoá giữ như đầu vào). */
export function computeEpisodeStats(
  episode: Readonly<Record<string, EpisodeColumn>>,
  quantiles: readonly number[] = DEFAULT_QUANTILES,
): DatasetStats {
  const out: Record<string, FeatureStats> = {};
  for (const [key, col] of Object.entries(episode)) {
    out[key] =
      col.kind === 'image' ? computeImageStats(col, quantiles) : computeVectorStats(col, quantiles);
  }
  return out;
}

// ---------------------------------------------------------------------------------- gộp

function promote(dtypes: readonly StatDtype[]): StatDtype {
  if (dtypes.every((d) => d === 'int64')) return 'int64';
  if (dtypes.every((d) => d === 'float32')) return 'float32';
  return 'float64';
}

/** Tổng theo trục 0 của một chồng K mảng cùng cỡ, như NumPy (tuần tự, hoặc theo cặp khi mỗi mảng 1 phần tử). */
function stackSum(rows: readonly (readonly number[])[]): number[] {
  const k = rows.length;
  const dim = (rows[0] as readonly number[]).length;
  const flat = new Float64Array(k * dim);
  rows.forEach((row, i) => flat.set(row, i * dim));
  return sumAxis0(flat, k, dim, id);
}

/** `aggregate_feature_stats`. */
export function aggregateFeatureStats(list: readonly FeatureStats[]): FeatureStats {
  const first = list[0];
  if (first === undefined) throw new RangeError('aggregateFeatureStats: danh sách rỗng');
  const get = (s: FeatureStats, k: string): StatArray => {
    const a = s[k];
    if (a === undefined) throw new RangeError(`aggregateFeatureStats: thiếu ${k}`);
    return a;
  };
  const shape = get(first, 'mean').shape;
  const counts = list.map((s) => get(s, 'count').data[0] as number);
  const total = counts.reduce((a, b) => a + b, 0);
  const weightedMeans = list.map((s, i) =>
    get(s, 'mean').data.map((m) => m * (counts[i] as number)),
  );
  const totalMean = stackSum(weightedMeans).map((x) => x / total);
  const weightedVars = list.map((s, i) => {
    const std = get(s, 'std');
    const r: Round = std.dtype === 'float32' ? f32 : id;
    const mean = get(s, 'mean').data;
    return std.data.map((sd, j) => {
      const d = (mean[j] as number) - (totalMean[j] as number);
      return (r(sd * sd) + d * d) * (counts[i] as number);
    });
  });
  const totalVar = stackSum(weightedVars).map((x) => x / total);
  const pick = (k: string, fn: (a: number, b: number) => number): StatArray => {
    const arrs = list.map((s) => get(s, k));
    const data = (arrs[0] as StatArray).data.map((_, j) =>
      arrs.map((a) => a.data[j] as number).reduce((a, b) => fn(a, b)),
    );
    return { dtype: promote(arrs.map((a) => a.dtype)), shape, data };
  };
  const out: Record<string, StatArray> = {
    min: pick('min', Math.min),
    max: pick('max', Math.max),
    mean: { dtype: 'float64', shape, data: totalMean },
    std: { dtype: 'float64', shape, data: totalVar.map(Math.sqrt) },
    count: { dtype: 'int64', shape: [1], data: [total] },
  };
  const qkeys = Object.keys(first).filter((k) => /^q\d+$/.test(k));
  for (const q of qkeys) {
    if (!list.every((s) => s[q] !== undefined)) continue;
    const weighted = list.map((s, i) => get(s, q).data.map((x) => x * (counts[i] as number)));
    out[q] = { dtype: 'float64', shape, data: stackSum(weighted).map((x) => x / total) };
  }
  return out;
}

/** `aggregate_stats`: hợp các khoá; mỗi khoá gộp từ những bộ có khoá đó. */
export function aggregateStats(list: readonly DatasetStats[]): DatasetStats {
  const keys: string[] = [];
  for (const s of list) for (const k of Object.keys(s)) if (!keys.includes(k)) keys.push(k);
  const out: Record<string, FeatureStats> = {};
  for (const k of keys) {
    out[k] = aggregateFeatureStats(list.flatMap((s) => (s[k] === undefined ? [] : [s[k]])));
  }
  return out;
}

// ---------------------------------------------------------------------------------- stats.json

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

/** `repr(float)` của Python (ngắn nhất mà đọc lại đúng; mũ khi < 1e-4 hoặc ≥ 1e16). */
export function pyFloatRepr(x: number): string {
  if (Number.isNaN(x)) return 'NaN';
  if (x === Infinity) return 'Infinity';
  if (x === -Infinity) return '-Infinity';
  if (x === 0) return Object.is(x, -0) ? '-0.0' : '0.0';
  const [mant, expStr] = x.toExponential().split('e') as [string, string];
  const exp = Number(expStr);
  if (exp < -4 || exp >= 16) {
    const sign = exp < 0 ? '-' : '+';
    return `${mant}e${sign}${String(Math.abs(exp)).padStart(2, '0')}`;
  }
  const neg = mant.startsWith('-');
  const digits = mant.replace('-', '').replace('.', '');
  let s: string;
  if (exp >= 0) {
    s =
      digits.length > exp + 1
        ? `${digits.slice(0, exp + 1)}.${digits.slice(exp + 1)}`
        : `${digits.padEnd(exp + 1, '0')}.0`;
  } else {
    s = `0.${'0'.repeat(-exp - 1)}${digits}`;
  }
  return neg ? `-${s}` : s;
}

/** Dạng `serialize_dict`: mảng lồng theo shape, số nguyên cho `count`. */
export function statsToPlain(stats: DatasetStats): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [k, fs] of Object.entries(stats)) {
    const f: Record<string, unknown> = {};
    for (const [name, a] of Object.entries(fs)) f[name] = nest(a.data, a.shape);
    out[k] = f;
  }
  return out;
}

function dumpIndented(v: unknown, indent: number, level: number, isInt: boolean): string {
  const pad = ' '.repeat(indent * (level + 1));
  const end = ' '.repeat(indent * level);
  if (Array.isArray(v)) {
    if (v.length === 0) return '[]';
    return `[\n${v.map((x) => pad + dumpIndented(x, indent, level + 1, isInt)).join(',\n')}\n${end}]`;
  }
  if (typeof v === 'number') return isInt ? String(v) : pyFloatRepr(v);
  if (typeof v === 'object' && v !== null) {
    const entries = Object.entries(v as Record<string, unknown>);
    if (entries.length === 0) return '{}';
    return `{\n${entries
      .map(
        ([k, x]) =>
          `${pad}${JSON.stringify(k)}: ${dumpIndented(x, indent, level + 1, k === 'count')}`,
      )
      .join(',\n')}\n${end}}`;
  }
  throw new TypeError(`statsJson: kiểu ${typeof v}`);
}

/** Nội dung `meta/stats.json` như `write_stats` (`json.dump(indent=4, ensure_ascii=False)`). */
export function statsJson(stats: DatasetStats): string {
  return dumpIndented(statsToPlain(stats), 4, 0, false);
}

/**
 * Đọc lại `stats.json` (như `cast_stats_to_numpy`: mọi số thực thành float64, `count` int64). File sai thì ném
 * `DatasetError('dataset.meta_invalid')`: không phải JSON, gốc hoặc feature không phải object, tên `__proto__`.
 */
export function parseStatsJson(text: string): DatasetStats {
  const bad = (why: string): DatasetError =>
    new DatasetError('dataset.meta_invalid', `stats.json: ${why}`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw bad('không phải JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw bad('gốc phải là object { feature: thống kê }');
  }
  const out: Record<string, FeatureStats> = {};
  for (const [k, fs] of Object.entries(raw as Record<string, unknown>)) {
    // `JSON.parse` giữ "__proto__" là khoá riêng, nhưng gán `out["__proto__"]` đổi prototype: khoá mất mà không báo.
    if (k === '__proto__') throw bad(`tên feature '${k}' không hợp lệ`);
    if (typeof fs !== 'object' || fs === null || Array.isArray(fs)) {
      throw bad(`feature '${k}' phải là object`);
    }
    const f: Record<string, StatArray> = {};
    for (const [name, v] of Object.entries(fs)) {
      if (name === '__proto__') {
        throw bad(`feature '${k}' có tên thống kê '${name}' không hợp lệ`);
      }
      const shape: number[] = [];
      let cur: unknown = v;
      while (Array.isArray(cur)) {
        shape.push(cur.length);
        cur = cur[0];
      }
      const data = (Array.isArray(v) ? v.flat(Infinity) : [v]) as number[];
      f[name] = {
        dtype: name === 'count' ? 'int64' : 'float64',
        shape: shape.length ? shape : [1],
        data,
      };
    }
    out[k] = f;
  }
  return out;
}
