// SPDX-License-Identifier: Apache-2.0
// WP-304b: writer tính stats mỗi `endEpisode`, ghi cột `stats/…` vào meta/episodes và gộp `stats.json` như
// LeRobot 0.6.1; ảnh lấy mẫu `sample_indices` từ đệm khung. Đối chiếu LeRobot Python (T3.3):
// tools/compat/tests/test_dataset_v3_stats.py qua COMPAT_CASES_DIR. Đo thời gian: `STATS_BENCH=1`.
/// <reference types="node" />
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as parquetWasm from 'parquet-wasm';
import { describe, expect, it } from 'vitest';
import type { DatasetFrame, DatasetMeta, DatasetStore } from '@faibotic/contracts';
import * as datasetV3 from '../src/dataset-v3/index.ts';
import { fakePixels, patternRgb } from './fake-pixels.ts';
import { FsStore } from './fs-store.ts';
import { fakeMp4 } from './fake-mp4.ts';

const encodeParquet = datasetV3.parquetEncoder(parquetWasm);
const decodeParquet = datasetV3.parquetDecoder(parquetWasm);
const NAMES = ['a.pos', 'b.pos'];
const CAMS = ['up', 'side'] as const;

function metaOf(width: number, height: number, repoId = 'faibotic/stats-unit'): DatasetMeta {
  const video = {
    dtype: 'video',
    shape: [height, width, 3],
    names: ['height', 'width', 'channels'],
  } as const;
  return {
    repoId,
    robotType: 'so_follower',
    fps: 30,
    features: {
      action: { dtype: 'float32', shape: [2], names: NAMES },
      'observation.state': { dtype: 'float32', shape: [2], names: NAMES },
      'observation.images.up': video,
      'observation.images.side': video,
    },
  };
}

class FakeFrame {
  closed = false;
  constructor(
    readonly displayWidth: number,
    readonly displayHeight: number,
    readonly seed: number,
  ) {}
  close(): void {
    this.closed = true;
  }
}

class FakeTrack implements datasetV3.VideoTrackEncoder {
  n = 0;
  readonly error = null;
  readonly fullRange = false;
  constructor(private readonly cfg: datasetV3.VideoTrackConfig) {}
  encode(): void {
    this.n += 1;
  }
  readonly queue = 0;
  get bytes(): number {
    return this.n;
  }
  finish(): Promise<Uint8Array> {
    return fakeMp4(this.cfg, this.n, `mp4:${this.n}`);
  }
  abort(): void {}
}

/** Bộ mã hoá giả; `pixels` có thể chậm (`delayMs`) hoặc lỗi ở khung `failAt`. */
function backend(o: { delayMs?: number; failAt?: number } = {}): datasetV3.VideoBackend {
  let calls = 0;
  return {
    supported: () => Promise.resolve(true),
    open: (cfg) => new FakeTrack(cfg),
    pixels: (frame) => {
      const k = calls++;
      if (k === o.failAt) return Promise.reject(new Error('giả lỗi đọc ảnh'));
      const seed = (frame as unknown as { seed?: number }).seed ?? 0;
      // Hạt giống âm: ảnh nhiễu đều (không nén được), như ảnh camera tối nhiều nhiễu.
      const p =
        seed < 0
          ? Promise.resolve({
              width: frame.displayWidth,
              height: frame.displayHeight,
              format: 'RGB' as const,
              data: noiseRgb(frame.displayWidth * frame.displayHeight * 3, -seed),
            })
          : fakePixels(frame);
      return o.delayMs === undefined
        ? p
        : p.then((x) => new Promise((r) => setTimeout(() => r(x), o.delayMs)));
    },
  };
}

/** Khung `i` của episode `ep`: giá trị suy ra được, ảnh mỗi camera mang hạt giống riêng. */
function frameOf(ep: number, i: number, w: number, h: number): DatasetFrame {
  const k = ep * 1000 + i;
  return {
    values: {
      action: Float32Array.of(Math.sin(k) * 90, k / 7),
      'observation.state': Float32Array.of(Math.cos(k) * 45, -k / 3),
    },
    images: Object.fromEntries(
      CAMS.map((c, j) => [
        `observation.images.${c}`,
        {
          frame: new FakeFrame(w, h, seedOf(ep, i, j)) as unknown as VideoFrame,
          camera: c,
          tick: i,
          tCaptureMs: i * 33,
        },
      ]),
    ),
    t: i * 33,
  };
}
/** Đợi tới khi `ok()` (ghi đệm nén chạy bất đồng bộ). */
async function until(ok: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('quá hạn chờ');
    await new Promise((r) => setTimeout(r, 5));
  }
}
function noiseRgb(n: number, seed: number): Uint8Array {
  let x = seed >>> 0;
  return Uint8Array.from(
    { length: n },
    () => (x = (Math.imul(x, 1664525) + 1013904223) >>> 0) >>> 24,
  );
}
/** Khung `ImageSampler` giữ ở cuối episode `n` khung: bội của bước nhỏ nhất `3·2^k` cho ≤ 600 khung. */
function sampledIndices(n: number): number[] {
  let step = datasetV3.SAMPLE_STEP;
  while (Math.ceil(n / step) > datasetV3.SAMPLE_CAP) step *= 2;
  return Array.from({ length: Math.ceil(n / step) }, (_, k) => k * step);
}
const yieldNow = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const seedOf = (ep: number, i: number, cam: number): number => ep * 7 + i * 3 + cam * 101;

/** Stats tính thẳng bằng `computeEpisodeStats` trên cùng dữ liệu (đầu vào chuẩn để so writer). */
function expected(
  ep: number,
  n: number,
  from: number,
  taskIndex: number,
  w: number,
  h: number,
): datasetV3.DatasetStats {
  const vec = (key: 'action' | 'observation.state'): datasetV3.EpisodeColumn => {
    const data = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) data.set(frameOf(ep, i, 1, 1).values[key] as Float32Array, i * 2);
    return { kind: 'vector', dtype: 'float32', rows: n, dim: 2, data };
  };
  const img = (cam: number): datasetV3.EpisodeColumn => ({
    kind: 'image',
    frames: sampledIndices(n).map((i) => ({
      width: w,
      height: h,
      channels: 3,
      data: patternRgb(w, h, seedOf(ep, i, cam)),
    })),
  });
  const ints = (f: (i: number) => number): datasetV3.EpisodeColumn => ({
    kind: 'vector',
    dtype: 'int64',
    rows: n,
    dim: 1,
    data: Array.from({ length: n }, (_, i) => f(i)),
  });
  // Ảnh: cùng cách writer tính (histogram gộp của các khung ImageSampler giữ).
  const imgStats = (cam: number): datasetV3.FeatureStats => {
    const frames = (img(cam) as unknown as { frames: datasetV3.ImageU8[] }).frames;
    const hist = new Float64Array(768);
    for (const f of frames) {
      const h = datasetV3.rgbHistogram(datasetV3.autoDownsample(f));
      h.forEach((x, i) => (hist[i] = (hist[i] as number) + x));
    }
    return datasetV3.ImageStatsAccumulator.fromHistogram(hist, 3, frames.length).result();
  };
  const out = datasetV3.computeEpisodeStats({
    action: vec('action'),
    'observation.state': vec('observation.state'),
    'observation.images.up': img(0),
    'observation.images.side': img(1),
    timestamp: {
      kind: 'vector',
      dtype: 'float64',
      rows: n,
      dim: 1,
      data: Array.from({ length: n }, (_, i) => i / 30),
    },
    frame_index: ints((i) => i),
    episode_index: ints(() => ep),
    index: ints((i) => from + i),
    task_index: ints(() => taskIndex),
  });
  return {
    ...out,
    'observation.images.up': imgStats(0),
    'observation.images.side': imgStats(1),
  };
}

/** So hai bộ stats: cùng khoá, cùng thứ tự, cùng shape; giá trị lệch ≤ `tol` (0 = trùng từng bit). */
function expectStats(got: datasetV3.DatasetStats, want: datasetV3.DatasetStats, tol = 0): void {
  expect(Object.keys(got)).toStrictEqual(Object.keys(want));
  for (const [k, fs] of Object.entries(want)) {
    expect(Object.keys(got[k] ?? {}), k).toStrictEqual(Object.keys(fs));
    for (const [s, a] of Object.entries(fs)) {
      const g = got[k]?.[s];
      expect(g?.shape, `${k}.${s}`).toStrictEqual(a.shape);
      if (tol === 0) expect(g?.data, `${k}.${s}`).toStrictEqual(a.data);
      else
        a.data.forEach((x, i) =>
          expect(Math.abs((g?.data[i] ?? NaN) - x), `${k}.${s}`).toBeLessThanOrEqual(tol),
        );
    }
  }
}

async function record(
  store: DatasetStore,
  plan: readonly number[],
  o: {
    w?: number;
    h?: number;
    resume?: boolean;
    firstEp?: number;
    be?: datasetV3.VideoBackend;
  } = {},
): Promise<void> {
  const w = o.w ?? 64;
  const h = o.h ?? 48;
  const writer = datasetV3.createV3Writer({
    store,
    encodeParquet,
    decodeParquet,
    video: o.be ?? backend(),
    // Vòng ghi trong test nhanh hơn 30 fps thật nhiều lần: không đo nhịp ở đây.
    maxEncodeQueue: 1000,
  });
  await writer.open(metaOf(w, h), { resume: o.resume ?? false });
  let ep = o.firstEp ?? 0;
  for (const n of plan) {
    for (let i = 0; i < n; i++) {
      writer.addFrame(frameOf(ep, i, w, h));
      if (i % 16 === 15) await yieldNow();
    }
    await writer.endEpisode(ep % 2 === 0 ? 'Gắp' : 'Đặt');
    ep += 1;
  }
  await writer.finalize();
}

async function episodeStats(store: DatasetStore, ep: number): Promise<datasetV3.DatasetStats> {
  const raw = await store.read(datasetV3.episodesPath(0, ep));
  const s = datasetV3.episodeStatsFromTable(decodeParquet(raw as Uint8Array), 0);
  if (s === null) throw new Error(`episode ${ep} không có stats`);
  return s;
}

describe('WP-304b: stats trong writer', { timeout: 60_000 }, () => {
  it('mỗi episode: cột số trùng từng bit computeEpisodeStats, ảnh từ histogram các khung ImageSampler giữ, stats.json gộp dần', async () => {
    const store = new datasetV3.MemoryStore();
    // 640×480 qua nhánh thu nhỏ; 130 khung > 100 nên lấy mẫu thật sự (không phải mọi khung).
    const plan = [130, 1, 40];
    await record(store, plan, { w: 640, h: 480 });
    let from = 0;
    const eps: datasetV3.DatasetStats[] = [];
    for (const [ep, n] of plan.entries()) {
      const want = expected(ep, n, from, ep % 2, 640, 480);
      const got = await episodeStats(store, ep);
      // Parquet giữ float64: so trên giá trị đã đổi sang float64 (cùng số, kiểu khác).
      expectStats(got, want);
      eps.push(want);
      from += n;
    }
    const stats = await datasetV3.readStats(store);
    const raw = new TextDecoder().decode((await store.read('meta/stats.json')) as Uint8Array);
    // Gộp dần như save_episode, ghi như write_stats.
    let agg: datasetV3.DatasetStats = eps[0] as datasetV3.DatasetStats;
    for (const e of eps.slice(1)) agg = datasetV3.aggregateStats([agg, e]);
    expect(raw).toBe(datasetV3.statsJson(agg));
    expect(datasetV3.statsFrames(stats)).toBe(171);
    expect(await store.list('.faibotic/')).toStrictEqual([]);
  });

  it('khung ảnh giữ trong RAM theo bước cố định, không ghi gì xuống kho; bỏ episode thì xoá', async () => {
    const store = new datasetV3.MemoryStore();
    const w = datasetV3.createV3Writer({
      store,
      encodeParquet,
      decodeParquet,
      video: backend(),
      maxEncodeQueue: 1000,
    });
    await w.open(metaOf(640, 480));
    for (let i = 0; i < 70; i++) w.addFrame(frameOf(0, i, 640, 480));
    await until(() => w.status().encodeQueue === 0);
    // Khung 0, 6, …, 66: 12 khung × 2 camera, mỗi khung chỉ giữ histogram 3 kB.
    expect(w.status().bufferedBytes).toBeGreaterThanOrEqual(2 * 12 * 3072);
    expect(w.status().bufferedBytes).toBeLessThan(200_000);
    expect(await store.list('.faibotic/frames/')).toStrictEqual([]);
    w.discardEpisode();
    expect(w.status().bufferedBytes).toBe(0);
    for (let i = 0; i < 40; i++) w.addFrame(frameOf(0, i, 640, 480));
    await w.endEpisode('Gắp');
    await w.finalize();
    expect(await store.list('.faibotic/')).toStrictEqual([]);
    expectStats(await episodeStats(store, 0), expected(0, 40, 0, 0, 640, 480));
  });

  it('ImageSampler: quá 600 khung thì bỏ một nửa, gấp đôi bước; tất định, rải đều', () => {
    const smp = new datasetV3.ImageSampler();
    const img = { width: 1, height: 1, channels: 3, data: new Uint8Array(3) };
    let read = 0;
    for (let i = 0; i < 9000; i++) {
      if (!smp.wants(i)) continue;
      read += 1;
      smp.add(i, img);
    }
    expect(smp.step).toBe(24);
    expect(smp.size).toBe(375);
    expect(sampledIndices(9000)).toHaveLength(375);
    // Chỉ đọc điểm ảnh ở khung được giữ lúc đó: 600 + 300 + 75·… ít hơn nhiều 9000.
    expect(read).toBeLessThan(1500);
  });

  it('đọc ảnh chậm vẫn đúng thứ tự khung; đọc ảnh lỗi thì episode hỏng (encode_failed), episode sau ghi được', async () => {
    const store = new datasetV3.MemoryStore();
    await record(store, [12], { be: backend({ delayMs: 1 }) });
    expectStats(await episodeStats(store, 0), expected(0, 12, 0, 0, 64, 48));

    const s2 = new datasetV3.MemoryStore();
    const w = datasetV3.createV3Writer({
      store: s2,
      encodeParquet,
      decodeParquet,
      video: backend({ failAt: 3 }),
    });
    await w.open(metaOf(64, 48));
    for (let i = 0; i < 8; i++) w.addFrame(frameOf(0, i, 64, 48));
    await expect(w.endEpisode('Gắp')).rejects.toMatchObject({
      code: 'dataset.encode_failed',
      detail: { feature: 'observation.images.side' },
    });
    expect(await s2.list('meta/')).toStrictEqual([]);
    for (let i = 0; i < 3; i++) w.addFrame(frameOf(0, i, 64, 48));
    await w.endEpisode('Gắp');
    await w.finalize();
    expect(datasetV3.statsFrames(await datasetV3.readStats(s2))).toBe(3);
    expect(await s2.list('.faibotic/')).toStrictEqual([]);
  });

  it('ước chỗ cần theo video + parquet; không đổi sau episode trơn hay nhiễu', async () => {
    const store = new datasetV3.MemoryStore();
    const w = datasetV3.createV3Writer({
      store,
      encodeParquet,
      decodeParquet,
      video: backend(),
      maxEncodeQueue: 1000,
    });
    await w.open(metaOf(640, 480));
    const before = w.estimateBytesPerSecond();
    // 2 camera × 250000/30 B/khung video, 2 vector 2 phần tử, 30 fps.
    expect(before).toBeCloseTo(30 * (2 * (250_000 / 30) + 16 + 40), 6);
    for (let i = 0; i < 70; i++) w.addFrame(frameOf(0, i, 640, 480));
    await w.endEpisode('Gắp');
    const noisy = (i: number): DatasetFrame => {
      const f = frameOf(1, i, 640, 480);
      for (const env of Object.values(f.images ?? {}))
        (env.frame as unknown as { seed: number }).seed = -1 - i;
      return f;
    };
    for (let i = 0; i < 70; i++) w.addFrame(noisy(i));
    await w.endEpisode('Đặt');
    expect(w.estimateBytesPerSecond()).toBe(before);
    await w.finalize();
    expect(datasetV3.statsFrames(await datasetV3.readStats(store))).toBe(140);
  });

  it('bộ mã hoá không đọc được điểm ảnh: không mở dataset có camera', async () => {
    const w = datasetV3.createV3Writer({
      store: new datasetV3.MemoryStore(),
      encodeParquet,
      video: { supported: () => Promise.resolve(true), open: (cfg) => new FakeTrack(cfg) },
    });
    await expect(w.open(metaOf(64, 48))).rejects.toMatchObject({
      code: 'dataset.codec_unsupported',
    });
  });

  it('info.json ghi lỗi: stats.json trả về bản trước, kho như trước episode đó', async () => {
    let failInfo = false;
    const store = new (class extends datasetV3.MemoryStore {
      override write(path: string, data: Uint8Array): Promise<void> {
        if (failInfo && path === 'meta/info.json') return Promise.reject(new Error('io'));
        return super.write(path, data);
      }
    })();
    const w = datasetV3.createV3Writer({ store, encodeParquet, decodeParquet, video: backend() });
    await w.open(metaOf(64, 48));
    for (let i = 0; i < 5; i++) w.addFrame(frameOf(0, i, 64, 48));
    await w.endEpisode('Gắp');
    const before = store.files.get('meta/stats.json');
    failInfo = true;
    for (let i = 0; i < 6; i++) w.addFrame(frameOf(1, i, 64, 48));
    await expect(w.endEpisode('Đặt')).rejects.toMatchObject({ code: 'dataset.io' });
    expect(store.files.get('meta/stats.json')).toStrictEqual(before);
    failInfo = false;
    for (let i = 0; i < 6; i++) w.addFrame(frameOf(1, i, 64, 48));
    await w.endEpisode('Đặt');
    await w.finalize();
    const s = await datasetV3.readStats(store);
    expect(datasetV3.statsFrames(s)).toBe(11);
  });

  it('ghi tiếp: gộp với stats.json cũ (không giữ nguyên); thiếu stats.json thì dựng lại từ meta/episodes', async () => {
    const one = new datasetV3.MemoryStore();
    await record(one, [20, 9, 33]);
    const two = new datasetV3.MemoryStore();
    await record(two, [20]);
    await record(two, [9, 33], { resume: true, firstEp: 1 });
    // Phiên mới đọc stats.json (float64) như load_stats; bản trong một phiên giữ float32 ở episode đầu (std**2
    // tính ở float32 như NumPy), nên lệch cỡ 1e-7.
    const a = (await datasetV3.readStats(one)) as datasetV3.DatasetStats;
    const b = (await datasetV3.readStats(two)) as datasetV3.DatasetStats;
    expectStats(b, a, 1e-6);
    expect(datasetV3.statsFrames(b)).toBe(62);

    const three = new datasetV3.MemoryStore();
    await record(three, [20, 9]);
    await three.remove('meta/stats.json');
    await record(three, [33], { resume: true, firstEp: 2 });
    expectStats((await datasetV3.readStats(three)) as datasetV3.DatasetStats, a, 1e-6);

    // Không có stats.json và meta/episodes không có cột stats (writer trước WP-304b): từ chối ghi tiếp.
    const old = new datasetV3.MemoryStore();
    await record(old, [4]);
    await old.remove('meta/stats.json');
    const ep = decodeParquet((await old.read(datasetV3.episodesPath(0, 0))) as Uint8Array);
    const keep = ep.schema.fields.filter((f) => !f.name.startsWith('stats/')).map((f) => f.name);
    await old.write(datasetV3.episodesPath(0, 0), encodeParquet(ep.select(keep)));
    const w = datasetV3.createV3Writer({
      store: old,
      encodeParquet,
      decodeParquet,
      video: backend(),
    });
    await expect(w.open(metaOf(64, 48), { resume: true })).rejects.toMatchObject({
      code: 'dataset.meta_invalid',
      detail: { reason: 'missing_stats' },
    });
  });

  it('đệm khung còn sót của bản writer cũ: khôi phục xoá .faibotic/frames/, stats khớp số episode đã chốt', async () => {
    const store = new datasetV3.MemoryStore();
    await record(store, [10]);
    await store.write(
      '.faibotic/open.json',
      new TextEncoder().encode(
        JSON.stringify({ version: 1, repoId: '', phase: 'recording', episode: 1, at: 0 }),
      ),
    );
    await store.write(`${datasetV3.SPOOL_DIR}0/0/000000.dfl`, Uint8Array.of(1, 2, 3));
    const r = await datasetV3.recoverDataset(store, { decode: decodeParquet });
    expect(r).toMatchObject({ state: 'recovered', episodes: 1, lostEpisode: 1 });
    expect(r.removed).toStrictEqual([`${datasetV3.SPOOL_DIR}0/0/000000.dfl`]);
    expect(await store.list('.faibotic/')).toStrictEqual([]);
    expect(datasetV3.statsFrames(await datasetV3.readStats(store))).toBe(10);
  });

  it('ghi bộ ca cho pytest: T3.3 với ảnh 640×480 (COMPAT_CASES_DIR)', async () => {
    const dir = process.env['COMPAT_CASES_DIR'];
    if (dir === undefined || dir === '') return;
    const root = join(dir, 'dataset-v3-stats');
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
    const plan = [130, 1, 7, 501];
    const store = new FsStore(join(root, 'dataset'));
    await record(store, plan.slice(0, 2), { w: 640, h: 480 });
    // Ghi tiếp ở phiên mới (stats.json đọc lại như load_stats).
    await record(store, plan.slice(2), { w: 640, h: 480, resume: true, firstEp: 2 });
    const seeds = plan.map((n, ep) =>
      CAMS.map((_, cam) => Array.from({ length: n }, (_, i) => seedOf(ep, i, cam))),
    );
    writeFileSync(
      join(root, 'source.json'),
      JSON.stringify({ cameras: CAMS.map((c) => `observation.images.${c}`), seeds, resumeAt: 2 }),
    );
  });

  it.runIf(process.env['STATS_BENCH'] === '1')(
    'đo: episode 5 phút × 2 camera 640×480 (9000 khung)',
    async () => {
      const store = new datasetV3.MemoryStore();
      // Vòng ghi nhanh hơn thời gian thực: nới trần hàng đợi, đo tổng thời gian so với 300 s thật.
      const w = datasetV3.createV3Writer({
        store,
        encodeParquet,
        decodeParquet,
        video: backend(),
        maxEncodeQueue: 100_000,
      });
      await w.open(metaOf(640, 480));
      const n = 9000;
      const t0 = performance.now();
      let worstAdd = 0;
      for (let i = 0; i < n; i++) {
        const a = performance.now();
        w.addFrame(frameOf(0, i, 640, 480));
        worstAdd = Math.max(worstAdd, performance.now() - a);
        if (i % 30 === 29) await new Promise((r) => setTimeout(r, 0));
      }
      const tLoop = performance.now();
      await until(() => w.status().encodeQueue === 0, 600_000);
      const t1 = performance.now();
      await w.endEpisode('Gắp');
      const t2 = performance.now();
      await w.finalize();
      const s = await datasetV3.readStats(store);
      console.log(
        JSON.stringify({
          frames: n,
          addFrameMsTotal: Math.round(tLoop - t0),
          drainMs: Math.round(t1 - tLoop),
          addFrameMsWorst: Number(worstAdd.toFixed(2)),
          endEpisodeMs: Math.round(t2 - t1),
          sampled: sampledIndices(n).length,
          estimateBytesPerSecond: Math.round(w.estimateBytesPerSecond()),
        }),
      );
      expect(datasetV3.statsFrames(s)).toBe(n);
    },
    600_000,
  );
});
