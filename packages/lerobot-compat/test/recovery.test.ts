// SPDX-License-Identifier: Apache-2.0
// WP-305b (T3.6 phần Node): ghi bền, file đánh dấu, khôi phục sau crash, ghi tiếp, khoá, dọn.
// "Crash" = kho ngừng nhận mọi lệnh từ thao tác thứ N (tab chết), có thể để lại file tạm dở; writer cũ bị bỏ
// mặc, writer mới mở lại bằng `resume`. Duyệt mọi N của một kịch bản 3 episode × 2 camera. Bản trình duyệt
// thật (giết Chrome bằng SIGKILL, video thật, LeRobotDataset 0.6.1): tools/spikes/codec/run-t36.sh.
/// <reference types="node" />
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import * as parquetWasm from 'parquet-wasm';
import { describe, expect, it } from 'vitest';
import type { DatasetFrame, DatasetMeta, DatasetStore, FrameEnvelope } from '@faibotic/contracts';
import * as datasetV3 from '../src/dataset-v3/index.ts';
import { fakePixels } from './fake-pixels.ts';
import { FsStore } from './fs-store.ts';
import { fakeMp4, fakeMp4Tag } from './fake-mp4.ts';

const encodeParquet = datasetV3.parquetEncoder(parquetWasm);
const decodeParquet = datasetV3.parquetDecoder(parquetWasm);
const NAMES = ['height', 'width', 'channels'];
const META: DatasetMeta = {
  repoId: 'faibotic/recovery',
  robotType: 'so_follower',
  fps: 30,
  features: {
    action: { dtype: 'float32', shape: [2], names: ['a.pos', 'b.pos'] },
    'observation.state': { dtype: 'float32', shape: [2], names: ['a.pos', 'b.pos'] },
    'observation.images.up': { dtype: 'video', shape: [48, 64, 3], names: NAMES },
    'observation.images.side': { dtype: 'video', shape: [48, 64, 3], names: NAMES },
  },
};
const META_NOVIDEO: DatasetMeta = {
  ...META,
  repoId: 'faibotic/recovery-novideo',
  features: {
    action: META.features['action']!,
    'observation.state': META.features['observation.state']!,
  },
};
const CAMS = ['up', 'side'] as const;
/** Kịch bản: [số khung, task] mỗi episode. */
const PLAN: readonly [number, string][] = [
  [4, 'Pick'],
  [2, 'Place'],
  [3, 'Pick'],
];

class CrashError extends Error {
  override name = 'CrashError';
}

/**
 * Kho trong bộ nhớ, nguyên tử như `DatasetStore` đòi; `crashAt` = số thao tác ghi/xoá được làm trước khi "tab
 * chết". Thao tác ghi bị chết để lại file tạm dở (`.crswap`) khi `torn`.
 */
class CrashStore implements DatasetStore {
  ops = 0;
  dead = false;
  constructor(
    readonly files: Map<string, Uint8Array>,
    private readonly crashAt = Number.POSITIVE_INFINITY,
    private readonly torn = true,
  ) {}
  private step(path: string, data?: Uint8Array): void {
    if (this.dead) throw new CrashError('tab đã chết');
    if (this.ops >= this.crashAt) {
      this.dead = true;
      if (this.torn && data !== undefined)
        this.files.set(`${path}.crswap`, data.slice(0, data.byteLength >> 1));
      throw new CrashError(`chết ở thao tác ${this.ops}`);
    }
    this.ops += 1;
  }
  write(path: string, data: Uint8Array): Promise<void> {
    try {
      this.step(path, data);
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
    this.files.set(path, data.slice());
    return Promise.resolve();
  }
  read(path: string): Promise<Uint8Array | null> {
    if (this.dead) return Promise.reject(new CrashError('tab đã chết'));
    return Promise.resolve(this.files.get(path)?.slice() ?? null);
  }
  remove(path: string): Promise<void> {
    try {
      this.step(path);
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
    this.files.delete(path);
    return Promise.resolve();
  }
  list(prefix: string): Promise<string[]> {
    if (this.dead) return Promise.reject(new CrashError('tab đã chết'));
    return Promise.resolve([...this.files.keys()].filter((p) => p.startsWith(prefix)).sort());
  }
}

/** `FsStore` chết từ thao tác ghi/xoá thứ `crashAt`; thao tác ghi bị chết để lại file tạm dở `.crswap` trên đĩa. */
class CrashFs extends FsStore {
  ops = 0;
  dead = false;
  constructor(
    private readonly dir: string,
    private readonly crashAt = Number.POSITIVE_INFINITY,
  ) {
    super(dir);
  }
  private step(path: string, data?: Uint8Array): Promise<void> | null {
    if (this.dead) return Promise.reject(new CrashError('tab đã chết'));
    if (this.ops >= this.crashAt) {
      this.dead = true;
      if (data !== undefined) {
        const tmp = join(this.dir, `${path}.crswap`);
        mkdirSync(dirname(tmp), { recursive: true });
        writeFileSync(tmp, data.slice(0, data.byteLength >> 1));
      }
      return Promise.reject(new CrashError(`chết ở thao tác ${this.ops}`));
    }
    this.ops += 1;
    return null;
  }
  override write(path: string, data: Uint8Array): Promise<void> {
    return this.step(path, data) ?? super.write(path, data);
  }
  override remove(path: string): Promise<void> {
    return this.step(path) ?? super.remove(path);
  }
}

class FakeTrack implements datasetV3.VideoTrackEncoder {
  readonly indices: number[] = [];
  readonly error = null;
  readonly fullRange = false;
  constructor(readonly cfg: datasetV3.VideoTrackConfig) {}
  encode(_f: VideoFrame, index: number): void {
    this.indices.push(index);
  }
  get queue(): number {
    return 0;
  }
  get bytes(): number {
    return this.indices.length * 10;
  }
  finish(): Promise<Uint8Array> {
    return fakeMp4(this.cfg, this.indices.length, `mp4:${this.indices.join()}`);
  }
  abort(): void {}
}
const video: datasetV3.VideoBackend = {
  supported: () => Promise.resolve(true),
  open: (cfg) => new FakeTrack(cfg),
  pixels: fakePixels,
};

/** Khung số `k` toàn cục (giá trị suy ra được từ `k` để kiểm sau khôi phục). */
function frame(k: number, withVideo: boolean): DatasetFrame {
  const images: Record<string, FrameEnvelope> = {};
  if (withVideo)
    for (const cam of CAMS)
      images[`observation.images.${cam}`] = {
        frame: { displayWidth: 64, displayHeight: 48, close: () => undefined } as VideoFrame,
        camera: cam,
        tick: k,
        tCaptureMs: k * 33,
      };
  return {
    values: { action: Float32Array.of(k, -k), 'observation.state': Float32Array.of(k / 2, k * 2) },
    images,
    t: k * 33,
  };
}

/** Khung đầu (toàn cục) của episode `ep` trong PLAN. */
const firstFrame = (ep: number): number => PLAN.slice(0, ep).reduce((s, [n]) => s + n, 0);

function writer(
  store: DatasetStore,
  withVideo = true,
): ReturnType<typeof datasetV3.createV3Writer> {
  return datasetV3.createV3Writer({
    store,
    encodeParquet,
    decodeParquet,
    ...(withVideo ? { video } : {}),
  });
}

/** Dataset v3 do LeRobot 0.6.1 ghi (3 episode một file, `tools/compat/fixtures/dataset_v3_python`). */
const PY_ROOT = join(import.meta.dirname, '../../../tools/compat/fixtures/dataset_v3_python');
const PY_META: DatasetMeta = { ...META_NOVIDEO, repoId: 'faibotic/python-src' };
/** Số khung của fixture Python (4 + 2 + 3). */
const PY_FRAMES = 9;
function pythonDataset(): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  for (const e of readdirSync(PY_ROOT, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const full = join(e.parentPath, e.name);
    out.set(relative(PY_ROOT, full).split(sep).join('/'), new Uint8Array(readFileSync(full)));
  }
  return out;
}
const snapshot = (m: ReadonlyMap<string, Uint8Array>): Map<string, Uint8Array> =>
  new Map([...m].map(([k, v]) => [k, Uint8Array.from(v)]));

/** Ghi các episode `from..PLAN.length-1`; trả số episode đã chốt (endEpisode xong) trước khi kho chết. */
async function record(
  store: DatasetStore,
  from: number,
  opts: { resume: boolean; withVideo?: boolean; stopMidEpisode?: number },
): Promise<{ committed: number; crashed: boolean }> {
  const withVideo = opts.withVideo ?? true;
  const w = writer(store, withVideo);
  let committed = from;
  try {
    await w.begin(withVideo ? META : META_NOVIDEO, { resume: opts.resume });
    for (let ep = from; ep < PLAN.length; ep++) {
      const [n, task] = PLAN[ep] ?? [0, ''];
      for (let i = 0; i < n; i++) {
        w.addFrame(frame(firstFrame(ep) + i, withVideo));
        if (opts.stopMidEpisode === ep && i === 1) return { committed, crashed: true };
      }
      await w.endEpisode(task);
      committed = ep + 1;
    }
    await w.finalize();
  } catch (e) {
    if (e instanceof CrashError || (e as { message?: string }).message?.includes('chết')) {
      return { committed, crashed: true };
    }
    throw e;
  }
  return { committed, crashed: false };
}

/**
 * `stats.json` khớp đúng `k` episode đã chốt: `count` của `index` bằng `total_frames`, và bằng stats gộp dần từ
 * cột `stats/…` của `meta/episodes` (lệch chỉ do kiểu float32/float64 của bản trong bộ nhớ).
 */
async function expectStatsConsistent(store: DatasetStore, k: number, what: string): Promise<void> {
  const stats = await datasetV3.readStats(store);
  if (k === 0) {
    expect(stats, what).toBeNull();
    return;
  }
  const info = await datasetV3.readInfo(store);
  expect(datasetV3.statsFrames(stats), what).toBe(info?.total_frames);
  const eps = await datasetV3.readEpisodeStats(store, decodeParquet, k);
  expect(eps, what).not.toBeNull();
  const want = datasetV3.foldStats(eps ?? []) ?? {};
  expect(Object.keys(stats ?? {}).sort(), what).toStrictEqual(Object.keys(want).sort());
  for (const [key, fs] of Object.entries(want)) {
    for (const [name, a] of Object.entries(fs)) {
      const got = stats?.[key]?.[name];
      expect(got?.shape, `${what} ${key}.${name}`).toStrictEqual(a.shape);
      a.data.forEach((x, i) => {
        const y = got?.data[i] ?? Number.NaN;
        expect(Math.abs(y - x), `${what} ${key}.${name}`).toBeLessThanOrEqual(
          1e-6 * Math.max(1, Math.abs(x)),
        );
      });
    }
  }
}

/** Kiểm dataset trên kho đúng `k` episode đầu của PLAN, từng giá trị. */
async function expectDataset(store: DatasetStore, k: number, withVideo = true): Promise<void> {
  const info = await datasetV3.readInfo(store);
  expect(info?.total_episodes).toBe(k);
  expect(info?.total_frames).toBe(firstFrame(k));
  const files = await datasetV3.datasetFiles(store);
  const want = ['meta/info.json', 'meta/tasks.parquet'];
  if (k > 0) want.push('meta/stats.json');
  await expectStatsConsistent(store, k, `${k} episode`);
  for (let ep = 0; ep < k; ep++) {
    want.push(datasetV3.dataPath(0, ep), datasetV3.episodesPath(0, ep));
    if (withVideo)
      for (const cam of CAMS) want.push(datasetV3.videoPath(`observation.images.${cam}`, 0, ep));
  }
  expect(files).toStrictEqual(want.sort());
  const tasks = await datasetV3.readTasks(store, decodeParquet);
  for (let ep = 0; ep < k; ep++) {
    const t = decodeParquet((await store.read(datasetV3.dataPath(0, ep))) as Uint8Array);
    const [n, task] = PLAN[ep] ?? [0, ''];
    expect(t.numRows).toBe(n);
    for (let i = 0; i < n; i++) {
      const g = firstFrame(ep) + i;
      expect(Array.from(t.getChild('action')?.at(i) as Float32Array)).toStrictEqual([g, -g]);
      expect(t.getChild('index')?.at(i)).toBe(BigInt(g));
      expect(t.getChild('episode_index')?.at(i)).toBe(BigInt(ep));
      expect(tasks[Number(t.getChild('task_index')?.at(i))]).toBe(task);
    }
    if (withVideo) {
      const mp4 = fakeMp4Tag(await store.read(datasetV3.videoPath('observation.images.up', 0, ep)));
      expect(mp4).toBe(`mp4:${Array.from({ length: n }, (_, i) => i).join()}`);
    }
  }
  const eps = await datasetV3.readEpisodes(store, decodeParquet, k);
  expect(eps.map((e) => [e.index, e.frames, e.tasks])).toStrictEqual(
    PLAN.slice(0, k).map(([n, task], i) => [i, n, [task]]),
  );
}

describe('WP-305b: khôi phục sau crash', () => {
  it('chết ở mọi thao tác kho (có file tạm dở): mở lại bằng resume, K episode đầu nguyên, ghi tiếp đủ', async () => {
    // Duyệt mọi điểm chết: vài giây trên máy 4 nhân đang tải; trần 60 s.
    // Đếm số thao tác của một lần chạy trọn.
    const full = new CrashStore(new Map());
    expect(await record(full, 0, { resume: false })).toStrictEqual({
      committed: 3,
      crashed: false,
    });
    await expectDataset(full, 3);
    expect(await full.list('.faibotic/')).toStrictEqual([]);
    const total = full.ops;
    expect(total).toBeGreaterThan(20);
    for (let n = 0; n < total; n++) {
      for (const torn of [true, false]) {
        const files = new Map<string, Uint8Array>();
        const first = await record(new CrashStore(files, n, torn), 0, { resume: false });
        expect(first.crashed).toBe(true);
        // Mở lại: khôi phục rồi ghi tiếp từ episode đã chốt.
        const hadFiles = files.size > 0;
        const again = new CrashStore(files);
        const w = writer(again);
        const h = await w.open(META, { resume: true });
        const k = h.totalEpisodes;
        expect(k).toBe(first.committed);
        expect(h.recovery?.episodes).toBe(k);
        // Lần trước chết khi chưa xoá đánh dấu: luôn báo `recovered` (trừ khi chết trước cả lúc ghi đánh dấu).
        expect(h.recovery?.state).toBe(hadFiles ? 'recovered' : 'empty');
        // Chỉ xoá file tạm, file của episode ≥ K, và tasks/stats khi chưa chốt episode nào.
        for (const p of h.recovery?.removed ?? []) {
          const ord = datasetV3.fileOrdinal(p);
          const ok =
            datasetV3.isTempPath(p) ||
            (ord !== null && ord >= k) ||
            (k === 0 && (p === datasetV3.TASKS_PATH || p === datasetV3.STATS_PATH));
          expect(ok, p).toBe(true);
        }
        for (const p of h.recovery?.removed ?? []) expect(files.has(p)).toBe(false);
        // Dataset trên kho lúc này đúng K episode đầu (trước khi ghi tiếp).
        if (k > 0) await expectDataset(again, k);
        else expect(await datasetV3.datasetFiles(again)).toStrictEqual([]);
        w.discardEpisode();
        await w.finalize();
        expect((await record(again, k, { resume: true })).crashed).toBe(false);
        await expectDataset(again, 3);
        expect(await again.list('.faibotic/')).toStrictEqual([]);
      }
    }
  }, 60_000);

  it('T3.6: tab chết giữa episode 6: 5 episode đầu còn, episode 6 báo bị loại, ghi tiếp nhận chỉ số 5', async () => {
    const files = new Map<string, Uint8Array>();
    const store = new CrashStore(files);
    const w = writer(store, false);
    await w.begin(META_NOVIDEO);
    for (let ep = 0; ep < 5; ep++) {
      w.addFrame(frame(ep, false));
      await w.endEpisode('Pick');
    }
    w.addFrame(frame(99, false));
    w.addFrame(frame(100, false));
    // Đợi đánh dấu "recording" xuống kho, rồi bỏ writer (tab chết, mọi thứ trong RAM mất).
    await new Promise((r) => setTimeout(r, 0));
    const marker = await datasetV3.readMarker(store);
    expect(marker).toMatchObject({ phase: 'recording', episode: 5, repoId: META_NOVIDEO.repoId });
    const summary = await datasetV3.summarizeDataset(store, META_NOVIDEO.repoId);
    expect(summary).toMatchObject({ totalEpisodes: 5, needsRecovery: true });

    const w2 = writer(new CrashStore(files), false);
    const h = await w2.open(META_NOVIDEO, { resume: true });
    expect(h.recovery).toStrictEqual({
      state: 'recovered',
      episodes: 5,
      frames: 5,
      lostEpisode: 5,
      removed: [],
    });
    w2.addFrame(frame(7, false));
    expect(await w2.endEpisode('Place')).toStrictEqual({ index: 5, frames: 1 });
    const done = await w2.finalize();
    expect(done.totalEpisodes).toBe(6);
    expect(done.files).not.toContain('.faibotic/open.json');
    const s2 = await datasetV3.summarizeDataset(new CrashStore(files), META_NOVIDEO.repoId, {
      decode: decodeParquet,
    });
    expect(s2).toMatchObject({
      totalEpisodes: 6,
      totalFrames: 6,
      needsRecovery: false,
      codec: null,
    });
    expect(s2.episodes?.map((e) => e.tasks[0])).toStrictEqual([
      'Pick',
      'Pick',
      'Pick',
      'Pick',
      'Pick',
      'Place',
    ]);
  });

  it('recoverDataset (nút Khôi phục): dọn episode dở, xoá đánh dấu, lần sau là clean', async () => {
    const files = new Map<string, Uint8Array>();
    const ops = await (async () => {
      const s = new CrashStore(new Map());
      await record(s, 0, { resume: false, withVideo: false });
      return s.ops;
    })();
    // Chết ngay trước khi ghi info.json của episode 2 (thao tác áp chót trước đánh dấu cuối).
    let n = ops;
    for (; n > 0; n--) {
      const f = new Map<string, Uint8Array>();
      await record(new CrashStore(f, n), 0, { resume: false, withVideo: false });
      const info = await datasetV3.readInfo(new CrashStore(f));
      if (f.has(datasetV3.dataPath(0, 2)) && info?.total_episodes === 2) {
        for (const [k, v] of f) files.set(k, v);
        break;
      }
    }
    expect(n).toBeGreaterThan(0);
    const store = new CrashStore(files);
    // Chết sau khi ghi stats.json của episode 2: khôi phục (có decode như Studio) dựng lại stats của 2 episode.
    expect(datasetV3.statsFrames(await datasetV3.readStats(store))).toBe(firstFrame(3));
    const r = await datasetV3.recoverDataset(store, { decode: decodeParquet });
    expect(r).toMatchObject({ state: 'recovered', episodes: 2, lostEpisode: 2 });
    expect(r.removed).toContain(datasetV3.dataPath(0, 2));
    await expectDataset(store, 2, false);
    expect(await datasetV3.recoverDataset(store)).toStrictEqual({
      state: 'clean',
      episodes: 2,
      frames: firstFrame(2),
      lostEpisode: null,
      removed: [],
    });
  });

  it('giữ hành vi D1: vắng resume mà kho đã có info.json thì dataset.state, kho không bị sửa', async () => {
    const files = new Map<string, Uint8Array>();
    await record(new CrashStore(files), 0, { resume: false, withVideo: false });
    const before = new Map([...files].map(([k, v]) => [k, Uint8Array.from(v)]));
    for (const opts of [undefined, { resume: false }] as const) {
      await expect(
        writer(new CrashStore(files), false).begin(META_NOVIDEO, opts),
      ).rejects.toMatchObject({ code: 'dataset.state' });
      await expect(
        writer(new CrashStore(files), false).open(META_NOVIDEO, opts),
      ).rejects.toMatchObject({ code: 'dataset.state' });
    }
    expect([...files.keys()].sort()).toStrictEqual([...before.keys()].sort());
    for (const [k, v] of before) expect(files.get(k)).toStrictEqual(v);
  });

  it('không resume mà kho đã có dataset: dataset.state (exists); resume lệch meta: meta_invalid', async () => {
    const files = new Map<string, Uint8Array>();
    await record(new CrashStore(files), 0, { resume: false, withVideo: false });
    await expect(writer(new CrashStore(files), false).begin(META_NOVIDEO)).rejects.toMatchObject({
      code: 'dataset.state',
      detail: { reason: 'exists', episodes: 3 },
    });
    for (const [meta, field] of [
      [{ ...META_NOVIDEO, fps: 15 }, 'fps'],
      [{ ...META_NOVIDEO, robotType: 'koch' }, 'robot_type'],
      [
        {
          ...META_NOVIDEO,
          features: {
            ...META_NOVIDEO.features,
            action: { dtype: 'float32', shape: [2], names: ['x', 'y'] },
          },
        },
        'features.action',
      ],
    ] as const) {
      await expect(
        writer(new CrashStore(files), false).begin(meta as DatasetMeta, { resume: true }),
      ).rejects.toMatchObject({
        code: 'dataset.meta_invalid',
        detail: { reason: 'resume_mismatch', field },
      });
    }
    // Lỗi lúc begin không để lại khoá hay sửa dataset.
    await expectDataset(new CrashStore(files), 3, false);
  });

  it('resume cần decodeParquet khi đã có episode', async () => {
    const files = new Map<string, Uint8Array>();
    await record(new CrashStore(files), 0, { resume: false, withVideo: false });
    const w = datasetV3.createV3Writer({ store: new CrashStore(files), encodeParquet });
    await expect(w.begin(META_NOVIDEO, { resume: true })).rejects.toMatchObject({
      code: 'dataset.state',
    });
  });

  it('khoá kho: writer thứ hai bị từ chối (locked) tới khi writer đầu finalize; lỗi begin nhả khoá', async () => {
    const store = new datasetV3.MemoryStore() as datasetV3.MemoryStore & DatasetStore;
    let held = false;
    store.lock = () => {
      if (held)
        return Promise.reject(
          new datasetV3.DatasetError('dataset.state', 'bận', { reason: 'locked' }),
        );
      held = true;
      return Promise.resolve({ release: () => (held = false) });
    };
    const a = writer(store, false);
    await a.begin(META_NOVIDEO);
    await expect(writer(store, false).begin(META_NOVIDEO, { resume: true })).rejects.toMatchObject({
      detail: { reason: 'locked' },
    });
    a.addFrame(frame(0, false));
    await a.endEpisode('x');
    await a.finalize();
    expect(held).toBe(false);
    await expect(writer(store, false).begin(META_NOVIDEO)).rejects.toMatchObject({
      detail: { reason: 'exists' },
    });
    expect(held).toBe(false);
  });

  it('dataset do LeRobot ghi (nhiều episode một file) không bị xoá nhầm', async () => {
    const files = new Map<string, Uint8Array>();
    const store = new CrashStore(files);
    const info = {
      codebase_version: 'v3.0',
      fps: 30,
      robot_type: 'so_follower',
      total_episodes: 3,
      total_frames: 9,
      features: {},
    };
    files.set('meta/info.json', new TextEncoder().encode(JSON.stringify(info)));
    for (const p of [
      'data/chunk-000/file-000.parquet',
      'meta/episodes/chunk-000/file-000.parquet',
      'videos/observation.images.up/chunk-000/file-000.mp4',
      'meta/tasks.parquet',
      'meta/stats.json',
      'README.md',
    ])
      files.set(p, Uint8Array.of(1));
    files.set('data/chunk-000/file-000.parquet.faibotic-tmp', Uint8Array.of(1));
    const r = await datasetV3.recoverDataset(store);
    expect(r).toMatchObject({ state: 'recovered', episodes: 3, lostEpisode: null });
    expect(r.removed).toStrictEqual(['data/chunk-000/file-000.parquet.faibotic-tmp']);
    expect(files.size).toBe(7);
  });

  it('có đánh dấu mà thiếu file của episode đã chốt: dataset.io, không xoá gì', async () => {
    const files = new Map<string, Uint8Array>();
    const s = new CrashStore(files);
    const w = writer(s, false);
    await w.begin(META_NOVIDEO);
    w.addFrame(frame(0, false));
    await w.endEpisode('x');
    files.delete(datasetV3.dataPath(0, 0));
    files.set(datasetV3.dataPath(0, 1), Uint8Array.of(1));
    await expect(
      datasetV3.recoverDataset(new CrashStore(files), { decode: decodeParquet }),
    ).rejects.toMatchObject({
      code: 'dataset.io',
      detail: { reason: 'missing_files', missing: datasetV3.dataPath(0, 0) },
    });
    expect(files.has(datasetV3.dataPath(0, 1))).toBe(true);
  });

  it('ghi bộ ca cho pytest: dataset chết giữa episode rồi khôi phục và ghi tiếp (COMPAT_CASES_DIR)', async () => {
    const dir = process.env['COMPAT_CASES_DIR'];
    const root =
      dir !== undefined && dir !== ''
        ? join(dir, 'dataset-v3-recovered')
        : join(tmpdir(), `faibotic-v3-rec-${process.pid}`);
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
    const fs = new FsStore(join(root, 'dataset'));
    // Chết khi đang lưu episode 1 sau khi đã ghi data (file mồ côi trên đĩa), rồi mở lại và ghi tiếp.
    const probe = new CrashStore(new Map());
    await record(probe, 0, { resume: false, withVideo: false });
    const files = new Map<string, Uint8Array>();
    for (let n = 1; n < probe.ops; n++) {
      files.clear();
      await record(new CrashStore(files, n), 0, { resume: false, withVideo: false });
      if (
        files.has(datasetV3.dataPath(0, 1)) &&
        (await datasetV3.readInfo(new CrashStore(files)))?.total_episodes === 1
      )
        break;
    }
    for (const [p, d] of files) await fs.write(p, d);
    expect(await fs.read(datasetV3.dataPath(0, 1))).not.toBeNull();
    const w = writer(fs, false);
    const h = await w.open(META_NOVIDEO, { resume: true });
    expect(h.recovery).toMatchObject({ state: 'recovered', episodes: 1, lostEpisode: 1 });
    await w.finalize();
    await record(fs, 1, { resume: true, withVideo: false });
    await expectDataset(fs, 3, false);
    const frames = PLAN.flatMap(([n], ep) =>
      Array.from({ length: n }, (_, i) => {
        const k = firstFrame(ep) + i;
        return [
          [k, -k],
          [k / 2, k * 2],
        ];
      }),
    );
    writeFileSync(
      join(root, 'source.json'),
      JSON.stringify({ meta: META_NOVIDEO, episodes: PLAN, frames, recovery: h.recovery }),
    );
    if (dir === undefined || dir === '') rmSync(root, { recursive: true, force: true });
  });

  it('upload: danh sách file đẩy lên Hub không bao giờ có file dưới .faibotic/ hay file tạm, chỉ file dataset v3', async () => {
    // ADR 0002: repo dataset trên Hub chỉ có file dataset v3. Danh sách upload lấy từ `finalize().files`
    // (Studio), `open().files`, `datasetFiles` hoặc `exportDatasetFiles` (màn Dataset, dataset chưa chốt).
    const V3 =
      /^(?:meta\/(?:info\.json|stats\.json|tasks\.parquet)|(?:data|meta\/episodes)\/chunk-\d{3}\/file-\d{3}\.parquet|videos\/observation\.images\.[\w.-]+\/chunk-\d{3}\/file-\d{3}\.mp4)$/;
    const check = (paths: readonly string[], what: string): void => {
      for (const p of paths) {
        expect(p.split('/').includes('.faibotic'), `${what}: ${p}`).toBe(false);
        expect(datasetV3.isTempPath(p), `${what}: ${p}`).toBe(false);
        expect(V3.test(p), `${what}: ${p}`).toBe(true);
      }
    };
    const uploads = async (store: DatasetStore, what: string): Promise<void> => {
      check(await datasetV3.datasetFiles(store), `${what} datasetFiles`);
      check(Object.keys(await datasetV3.exportDatasetFiles(store)), `${what} exportDatasetFiles`);
    };
    // Lúc đang ghi (còn file đánh dấu), sau finalize, và sau crash ở mọi thao tác kho rồi mở lại bằng resume.
    const live = new CrashStore(new Map());
    const w = writer(live);
    check((await w.open(META)).files, 'open');
    w.addFrame(frame(0, true));
    await w.endEpisode('Pick');
    w.addFrame(frame(1, true));
    await new Promise((r) => setTimeout(r, 0));
    expect(await live.list('.faibotic/')).toStrictEqual([datasetV3.MARKER_PATH]);
    await uploads(live, 'đang ghi');
    w.discardEpisode();
    const done = await w.finalize();
    expect(done.files.length).toBeGreaterThan(0);
    check(done.files, 'finalize');
    await uploads(live, 'sau finalize');

    const total = new CrashStore(new Map());
    await record(total, 0, { resume: false });
    for (let n = 0; n < total.ops; n++) {
      const files = new Map<string, Uint8Array>();
      await record(new CrashStore(files, n, true), 0, { resume: false });
      // File nội bộ lạ do bản sau để lại cũng không lên Hub.
      files.set('.faibotic/khac/x.json', new Uint8Array([1]));
      await uploads(new CrashStore(files), `chết ở ${n}`);
      const again = new CrashStore(files);
      const w2 = writer(again);
      check((await w2.open(META, { resume: true })).files, `open resume ${n}`);
      w2.addFrame(frame(0, true));
      await w2.endEpisode('Pick');
      const h = await w2.finalize();
      check(h.files, `finalize ${n}`);
      expect(h.files).toStrictEqual(await datasetV3.datasetFiles(again));
    }
  });

  it('kho thiếu info.json không có dấu ghi dở (bản chép dataset Python): dataset.state unknown_layout, không xoá gì', async () => {
    const py = pythonDataset();
    expect(py.has('data/chunk-000/file-000.parquet')).toBe(true);
    const cases: [string, Map<string, Uint8Array>][] = [];
    // Bản chép thiếu info.json, có thêm README và file tạm.
    const noInfo = new Map(py);
    noInfo.delete('meta/info.json');
    noInfo.set('README.md', new TextEncoder().encode('# dataset'));
    noInfo.set('meta/stats.json.crswap', Uint8Array.of(1));
    cases.push(['thiếu info.json', noInfo]);
    // info.json nói 0 episode (như LeRobotDataset.create vừa tạo) mà đã có file dữ liệu.
    const zero = new Map(py);
    const info = JSON.parse(new TextDecoder().decode(py.get('meta/info.json'))) as Record<
      string,
      unknown
    >;
    zero.set(
      'meta/info.json',
      new TextEncoder().encode(JSON.stringify({ ...info, total_episodes: 0, total_frames: 0 })),
    );
    cases.push(['info.json 0 episode', zero]);
    for (const [what, files] of cases) {
      const before = snapshot(files);
      const unknown = { code: 'dataset.state', detail: { reason: 'unknown_layout' } };
      await expect(datasetV3.recoverDataset(new CrashStore(files)), what).rejects.toMatchObject(
        unknown,
      );
      for (const resume of [false, true]) {
        await expect(
          writer(new CrashStore(files), false).open(PY_META, { resume }),
          `${what} resume=${resume}`,
        ).rejects.toMatchObject(unknown);
      }
      // Xem tóm tắt không sửa kho.
      await datasetV3.summarizeDataset(new CrashStore(files), PY_META.repoId);
      expect([...files.keys()].sort(), what).toStrictEqual([...before.keys()].sort());
      for (const [k, v] of before) expect(files.get(k), `${what} ${k}`).toStrictEqual(v);
    }
    // Có dấu ghi dở của writer này (lần ghi đầu chết trước khi chốt): vẫn dọn file của writer, giữ file lạ.
    const own = new Map<string, Uint8Array>();
    const w = writer(new CrashStore(own), false);
    await w.open(META_NOVIDEO);
    w.addFrame(frame(0, false));
    await new Promise((r) => setTimeout(r, 0));
    own.set(datasetV3.dataPath(0, 0), Uint8Array.of(1));
    own.set(datasetV3.TASKS_PATH, Uint8Array.of(1));
    own.set('README.md', Uint8Array.of(1));
    const r = await datasetV3.recoverDataset(new CrashStore(own));
    expect(r).toMatchObject({ state: 'recovered', episodes: 0, lostEpisode: 0 });
    expect(r.removed).toStrictEqual([datasetV3.dataPath(0, 0), datasetV3.TASKS_PATH]);
    expect([...own.keys()]).toStrictEqual(['README.md']);
  });

  it('dataset Python (3 episode một file): ghi tiếp, chết ở mọi thao tác kho, khôi phục theo meta/episodes, ghi tiếp đủ', async () => {
    const py = pythonDataset();
    const pyFiles = snapshot(py);
    const MORE: readonly [number, string][] = [
      [2, 'Place'],
      [3, 'Stack'],
    ];
    const resumeAndRecord = async (store: DatasetStore): Promise<number> => {
      const w = writer(store, false);
      let done = 3;
      try {
        const h = await w.open(PY_META, { resume: true });
        done = h.totalEpisodes;
        for (const [n, task] of MORE.slice(done - 3)) {
          // Khung toàn cục nối tiếp, cùng quy ước giá trị với fixture Python.
          const g0 = PY_FRAMES + MORE.slice(0, done - 3).reduce((x, [m]) => x + m, 0);
          for (let i = 0; i < n; i++) w.addFrame(frame(g0 + i, false));
          await w.endEpisode(task);
          done += 1;
        }
        await w.finalize();
      } catch (e) {
        if (e instanceof CrashError || (e as { message?: string }).message?.includes('chết'))
          return done;
        throw e;
      }
      return done;
    };
    const full = new CrashStore(new Map(py));
    expect(await resumeAndRecord(full)).toBe(5);
    expect((await datasetV3.readInfo(full))?.total_episodes).toBe(5);
    // Episode mới nằm ở file riêng (chỉ số file = chỉ số episode), file Python giữ nguyên.
    expect(full.files.has(datasetV3.dataPath(0, 3))).toBe(true);
    const total = full.ops;
    // Ca đưa cho pytest: chết giữa lúc lưu episode 4 (episode 3 đã chốt, data của episode 4 đã ghi).
    let emitAt = -1;
    let emitted = false;
    for (let n = 0; n < total; n++) {
      const files = new Map(py);
      const k = await resumeAndRecord(new CrashStore(files, n, true));
      if (emitAt < 0 && k === 4 && files.has(datasetV3.dataPath(0, 4))) {
        emitAt = n;
        emitted = true;
      }
      const again = new CrashStore(files);
      const w = writer(again, false);
      const h = await w.open(PY_META, { resume: true });
      expect(h.totalEpisodes, `chết ở ${n}`).toBe(k);
      // Khôi phục không xoá, không sửa file của 3 episode Python.
      for (const [p, d] of pyFiles)
        if (p !== datasetV3.INFO_PATH && p !== datasetV3.TASKS_PATH && p !== datasetV3.STATS_PATH)
          expect(files.get(p), `chết ở ${n}: ${p}`).toStrictEqual(d);
      const eps = await datasetV3.readEpisodes(again, decodeParquet, h.totalEpisodes);
      expect(eps.map((e) => e.index)).toStrictEqual(
        Array.from({ length: h.totalEpisodes }, (_, i) => i),
      );
      w.discardEpisode();
      await w.finalize();
      // Ghi tiếp phần còn lại: đủ 5 episode.
      expect(await resumeAndRecord(again)).toBe(5);
      if (n === emitAt) {
        const dir = process.env['COMPAT_CASES_DIR'];
        if (dir !== undefined && dir !== '') {
          const root = join(dir, 'dataset-v3-python-resumed');
          rmSync(root, { recursive: true, force: true });
          const fs = new FsStore(join(root, 'dataset'));
          for (const [p, d] of files) await fs.write(p, d);
          writeFileSync(
            join(root, 'source.json'),
            JSON.stringify({
              repoId: PY_META.repoId,
              crashedAt: n,
              recovery: h.recovery,
              episodes: [[4, 'Pick'], [2, 'Place'], [3, 'Pick'], ...MORE],
            }),
          );
        }
      }
    }
    expect(emitted).toBe(true);
  });

  it('tasks.parquet không giữ task của episode dở: chết ở mọi thao tác kho, task mỗi episode khác nhau', async () => {
    const TASKS = ['Gắp', 'Đặt', 'Xếp', 'Đẩy'];
    const run = async (store: DatasetStore, from: number): Promise<number> => {
      const w = writer(store, false);
      let done = from;
      try {
        await w.open(META_NOVIDEO, { resume: from > 0 });
        for (let ep = from; ep < TASKS.length; ep++) {
          w.addFrame(frame(ep, false));
          w.addFrame(frame(ep + 100, false));
          await w.endEpisode(TASKS[ep] ?? '');
          done = ep + 1;
        }
        await w.finalize();
      } catch (e) {
        if (e instanceof CrashError || (e as { message?: string }).message?.includes('chết'))
          return done;
        throw e;
      }
      return done;
    };
    const expectTasks = async (store: DatasetStore, what: string): Promise<void> => {
      const info = await datasetV3.readInfo(store);
      const k = info?.total_episodes ?? 0;
      const tasks = await datasetV3.readTasks(store, decodeParquet);
      if (k === 0) return;
      expect(tasks, what).toStrictEqual(TASKS.slice(0, k));
      expect(info?.total_tasks, what).toBe(tasks.length);
    };
    const full = new CrashStore(new Map());
    expect(await run(full, 0)).toBe(TASKS.length);
    let extra = 0;
    for (let n = 0; n < full.ops; n++) {
      const files = new Map<string, Uint8Array>();
      await run(new CrashStore(files, n, true), 0);
      const k = (await datasetV3.readInfo(new CrashStore(files)))?.total_episodes ?? 0;
      if (k > 0 && (await datasetV3.readTasks(new CrashStore(files), decodeParquet)).length > k)
        extra += 1;
      // Nút "Khôi phục" (recoverDataset có encode/decode).
      const viaRecover = new Map(files);
      await datasetV3.recoverDataset(new CrashStore(viaRecover), {
        decode: decodeParquet,
        encode: encodeParquet,
      });
      await expectTasks(new CrashStore(viaRecover), `recover, chết ở ${n}`);
      // Mở lại bằng resume (writer khôi phục) rồi ghi tiếp đủ.
      const again = new CrashStore(files);
      const w = writer(again, false);
      const h = await w.open(META_NOVIDEO, { resume: true });
      await expectTasks(again, `open, chết ở ${n}`);
      w.discardEpisode();
      await w.finalize();
      expect(await run(again, h.totalEpisodes)).toBe(TASKS.length);
      await expectTasks(again, `ghi tiếp, chết ở ${n}`);
    }
    // Có điểm chết rơi đúng giữa ghi tasks.parquet và info.json (để test có nghĩa).
    expect(extra).toBeGreaterThan(0);
  });

  it('lỗi ghi (kho đầy) ở mọi thao tác của episode đầu, rồi finalize: open và recoverDataset thành công, kho sạch', async () => {
    /** Kho trong bộ nhớ ném QuotaExceededError từ thao tác thứ `failAt` (một lần, mọi lần ghi, hoặc mọi lần ghi/xoá). */
    class QuotaStore implements DatasetStore {
      ops = 0;
      constructor(
        readonly files: Map<string, Uint8Array>,
        private readonly failAt = Number.POSITIVE_INFINITY,
        private readonly mode: 'once' | 'writes' | 'all' = 'once',
      ) {}
      private check(kind: 'write' | 'remove'): Error | null {
        const i = this.ops++;
        const fail =
          this.mode === 'once'
            ? i === this.failAt
            : i >= this.failAt && (this.mode === 'all' || kind === 'write');
        return fail ? Object.assign(new Error('kho đầy'), { name: 'QuotaExceededError' }) : null;
      }
      write(path: string, data: Uint8Array): Promise<void> {
        const err = this.check('write');
        if (err !== null) return Promise.reject(err);
        this.files.set(path, data.slice());
        return Promise.resolve();
      }
      read(path: string): Promise<Uint8Array | null> {
        return Promise.resolve(this.files.get(path)?.slice() ?? null);
      }
      remove(path: string): Promise<void> {
        const err = this.check('remove');
        if (err !== null) return Promise.reject(err);
        this.files.delete(path);
        return Promise.resolve();
      }
      list(prefix: string): Promise<string[]> {
        return Promise.resolve([...this.files.keys()].filter((p) => p.startsWith(prefix)).sort());
      }
    }
    const session = async (store: DatasetStore, episodes: readonly string[]): Promise<number> => {
      const w = writer(store, false);
      try {
        await w.open(META_NOVIDEO);
      } catch (e) {
        // Đầy ngay ở file đánh dấu: không mở, kho không có gì.
        expect((e as { code?: string }).code).toMatch(/^dataset\.(quota|io)$/);
        return 0;
      }
      let ok = 0;
      for (const [ep, task] of episodes.entries()) {
        w.addFrame(frame(ep * 10, false));
        w.addFrame(frame(ep * 10 + 1, false));
        try {
          await w.endEpisode(task);
          ok += 1;
        } catch (e) {
          expect((e as { code?: string }).code).toMatch(/^dataset\.(quota|io)$/);
          if (w.status().episodeFrames > 0) w.discardEpisode();
          break;
        }
      }
      await w.finalize().catch(() => undefined);
      return ok;
    };
    for (const episodes of [['Gắp'], ['Gắp', 'Đặt']] as const) {
      const probe = new QuotaStore(new Map());
      expect(await session(probe, episodes)).toBe(episodes.length);
      // Thao tác của episode cuối (episode lỗi): từ sau phần đã chốt tới hết.
      const start =
        episodes.length === 1
          ? 0
          : await (async () => {
              const p = new QuotaStore(new Map());
              await session(p, episodes.slice(0, 1));
              return p.ops - 2;
            })();
      for (let n = start; n < probe.ops; n++) {
        for (const mode of ['once', 'writes', 'all'] as const) {
          const what = `${episodes.length} episode, lỗi từ ${n} (${mode})`;
          const files = new Map<string, Uint8Array>();
          const k = await session(new QuotaStore(files, n, mode), episodes);
          // Lần sau: kho hết đầy. Nút Khôi phục rồi mở lại; và mở thẳng bằng resume.
          const viaRecover = new Map(files);
          const r = await datasetV3.recoverDataset(new CrashStore(viaRecover), {
            decode: decodeParquet,
            encode: encodeParquet,
          });
          expect(r.episodes, what).toBe(k);
          expect(viaRecover.has(datasetV3.MARKER_PATH), what).toBe(false);
          const again = new CrashStore(files);
          const w = writer(again, false);
          const h = await w.open(META_NOVIDEO, { resume: true });
          expect(h.totalEpisodes, what).toBe(k);
          await w.finalize();
          for (const store of [new CrashStore(viaRecover), again]) {
            const left = await store.list('');
            if (k === 0) expect(left, `${what}: còn ${left.join()}`).toStrictEqual([]);
            else {
              await expectTasksConsistent(store, episodes.slice(0, k), what);
              await expectStatsConsistent(store, k, what);
              expect(await datasetV3.datasetFiles(store), what).toStrictEqual(
                [
                  'meta/info.json',
                  'meta/stats.json',
                  'meta/tasks.parquet',
                  ...Array.from({ length: k }, (_, i) => [
                    datasetV3.dataPath(0, i),
                    datasetV3.episodesPath(0, i),
                  ]).flat(),
                ].sort(),
              );
              expect(
                left.some((p) => datasetV3.isTempPath(p) || p.startsWith('.faibotic/')),
                what,
              ).toBe(false);
            }
          }
        }
      }
    }
  });

  it('dataset Python trên đĩa: ghi tiếp, chết ở mọi thao tác, khôi phục hoặc mở lại rồi đóng: chỉ còn bố cục v3.0 và file của người dùng', async () => {
    // Kho trên đĩa thật (cây thư mục, không chỉ danh sách file): không còn `.faibotic/`, file tạm, thư mục rỗng,
    // hay file của episode dở; README của người dùng giữ nguyên.
    const base = mkdtempSync(join(tmpdir(), 'faibotic-v3-pyfs-'));
    const README = new TextEncoder().encode('# dataset của lab\n');
    const fresh = (name: string): string => {
      const root = join(base, name);
      cpSync(PY_ROOT, root, { recursive: true });
      writeFileSync(join(root, 'README.md'), README);
      return root;
    };
    const MORE: readonly [number, string][] = [
      [2, 'Place'],
      [3, 'Stack'],
    ];
    const resumeAndRecord = async (store: DatasetStore): Promise<number> => {
      const w = writer(store, false);
      let done = 3;
      try {
        const h = await w.open(PY_META, { resume: true });
        done = h.totalEpisodes;
        for (const [n, task] of MORE.slice(done - 3)) {
          const g0 = PY_FRAMES + MORE.slice(0, done - 3).reduce((x, [m]) => x + m, 0);
          for (let i = 0; i < n; i++) w.addFrame(frame(g0 + i, false));
          await w.endEpisode(task);
          done += 1;
        }
        await w.finalize();
      } catch (e) {
        if (e instanceof CrashError || (e as { message?: string }).message?.includes('chết'))
          return done;
        throw e;
      }
      return done;
    };
    /** Cây thư mục (thư mục kết thúc bằng `/`). */
    const tree = (root: string): string[] =>
      readdirSync(root, { recursive: true, withFileTypes: true })
        .map(
          (e) =>
            relative(root, join(e.parentPath, e.name)).split(sep).join('/') +
            (e.isDirectory() ? '/' : ''),
        )
        .sort();
    const expectClean = async (root: string, what: string): Promise<number> => {
      const store = new FsStore(root);
      const info = await datasetV3.readInfo(store);
      const k = info?.total_episodes ?? 0;
      const paths = tree(root);
      const files = paths.filter((p) => !p.endsWith('/'));
      // Mọi file: bố cục v3.0 hoặc README của người dùng (nguyên nội dung).
      for (const p of files)
        expect(datasetV3.isV3Path(p) || p === 'README.md', `${what}: file lạ ${p}`).toBe(true);
      expect(readFileSync(join(root, 'README.md')), what).toStrictEqual(Buffer.from(README));
      // Không thư mục rỗng (mỗi thư mục là tiền tố của ít nhất một file).
      for (const d of paths.filter((p) => p.endsWith('/')))
        expect(
          files.some((f) => f.startsWith(d)),
          `${what}: thư mục rỗng ${d}`,
        ).toBe(true);
      // Không file mồ côi: mọi file data/episodes đều thuộc một episode đã chốt.
      const refs = await datasetV3.committedFiles(store, decodeParquet, info as datasetV3.InfoJson);
      expect(
        [...refs.episodes].sort((a, b) => a - b),
        what,
      ).toStrictEqual(Array.from({ length: k }, (_, i) => i));
      for (const p of files)
        if (datasetV3.fileOrdinal(p) !== null)
          expect(refs.files.has(p), `${what}: mồ côi ${p}`).toBe(true);
      // File của 3 episode Python không bị sửa.
      for (const p of [
        'data/chunk-000/file-000.parquet',
        'meta/episodes/chunk-000/file-000.parquet',
      ])
        expect(readFileSync(join(root, p)), `${what}: ${p}`).toStrictEqual(
          readFileSync(join(PY_ROOT, p)),
        );
      expect(await datasetV3.foreignFiles(store), what).toStrictEqual(['README.md']);
      expect(await datasetV3.datasetFiles(store), what).toStrictEqual(
        files.filter((p) => p !== 'README.md'),
      );
      return k;
    };
    try {
      const full = new CrashFs(fresh('full'));
      expect(await resumeAndRecord(full)).toBe(5);
      await expectClean(join(base, 'full'), 'không chết');
      let emitted = false;
      for (let n = 0; n < full.ops; n++) {
        for (const how of ['open', 'recover', 'recover-decode'] as const) {
          const what = `chết ở ${n}, ${how}`;
          const root = fresh(`${n}-${how}`);
          const k = await resumeAndRecord(new CrashFs(root, n));
          const store = new FsStore(root);
          if (how === 'open') {
            const w = writer(store, false);
            expect((await w.open(PY_META, { resume: true })).totalEpisodes, what).toBe(k);
            await w.finalize();
          } else {
            const r = await datasetV3.recoverDataset(
              store,
              how === 'recover' ? {} : { decode: decodeParquet, encode: encodeParquet },
            );
            expect(r.episodes, what).toBe(k);
          }
          expect(await expectClean(root, what)).toBe(k);
          // Ghi tiếp đủ 5 episode, vẫn sạch.
          expect(await resumeAndRecord(store), what).toBe(5);
          await expectClean(root, `${what}, ghi tiếp`);
          // Ca cho pytest: chết giữa lúc lưu episode 4 (data của nó đã ghi), nút Khôi phục, ghi tiếp, trên đĩa.
          const dir = process.env['COMPAT_CASES_DIR'];
          if (!emitted && how === 'recover' && k === 4 && dir !== undefined && dir !== '') {
            const probe = fresh(`${n}-probe`);
            await resumeAndRecord(new CrashFs(probe, n));
            if (readdirSync(join(probe, 'data/chunk-000')).includes('file-004.parquet')) {
              const out = join(dir, 'dataset-v3-python-disk');
              rmSync(out, { recursive: true, force: true });
              cpSync(root, join(out, 'dataset'), { recursive: true });
              writeFileSync(
                join(out, 'source.json'),
                JSON.stringify({
                  repoId: PY_META.repoId,
                  crashedAt: n,
                  episodes: [[4, 'Pick'], [2, 'Place'], [3, 'Pick'], ...MORE],
                  userFiles: ['README.md'],
                }),
              );
              emitted = true;
            }
          }
        }
      }
      const dir = process.env['COMPAT_CASES_DIR'];
      if (dir !== undefined && dir !== '') expect(emitted).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 60_000);

  it('file lạ trong dataset Python (README, .gitattributes, .cache/, file v3 không thuộc episode nào): không xoá, báo, không lên Hub, không ghi đè', async () => {
    const py = pythonDataset();
    const user: [string, Uint8Array][] = [
      ['README.md', Uint8Array.of(1)],
      ['.gitattributes', Uint8Array.of(2)],
      ['.cache/huggingface/download/meta/info.json.metadata', Uint8Array.of(3)],
      ['meta/ghi-chu.txt', Uint8Array.of(4)],
    ];
    // File theo tên v3, chỉ số ≥ total_episodes (3), không có dấu ghi dở của writer: không phải của writer.
    const stray: [string, Uint8Array][] = [
      [datasetV3.dataPath(0, 3), Uint8Array.of(5)],
      [datasetV3.videoPath('observation.images.cu', 0, 9), Uint8Array.of(6)],
    ];
    const files = new Map([...py, ...user, ...stray]);
    files.set('meta/stats.json.crswap', Uint8Array.of(7));
    const before = snapshot(files);
    const foreign = [...user, ...stray].map(([p]) => p).sort();
    expect(await datasetV3.foreignFiles(new CrashStore(files))).toStrictEqual(foreign);
    const v3 = [...py.keys()].sort();
    expect(await datasetV3.datasetFiles(new CrashStore(files))).toStrictEqual(v3);
    for (const opts of [{}, { decode: decodeParquet, encode: encodeParquet }]) {
      const r = await datasetV3.recoverDataset(new CrashStore(files), opts);
      expect(r).toMatchObject({ episodes: 3, lostEpisode: null });
      // Chỉ file tạm của kho bị xoá (lần đầu).
      expect(r.removed.every((p) => datasetV3.isTempPath(p))).toBe(true);
    }
    before.delete('meta/stats.json.crswap');
    expect([...files.keys()].sort()).toStrictEqual([...before.keys()].sort());
    for (const [k, v] of before) expect(files.get(k), k).toStrictEqual(v);
    // Ghi tiếp sẽ ghi đè file v3 lạ: từ chối, kho không đổi.
    await expect(
      writer(new CrashStore(files), false).open(PY_META, { resume: true }),
    ).rejects.toMatchObject({
      code: 'dataset.state',
      detail: {
        reason: 'unknown_layout',
        files: stray
          .map(([p]) => p)
          .sort()
          .join(','),
      },
    });
    expect([...files.keys()].sort()).toStrictEqual([...before.keys()].sort());
    // Người dùng dời file v3 lạ đi: ghi tiếp được, file lạ còn lại giữ nguyên và không lên Hub.
    for (const [p] of stray) files.delete(p);
    const w = writer(new CrashStore(files), false);
    const h = await w.open(PY_META, { resume: true });
    expect(h.files).toStrictEqual(v3);
    w.addFrame(frame(PY_FRAMES, false));
    await w.endEpisode('Stack');
    const done = await w.finalize();
    expect(done.files.some((p) => !datasetV3.isV3Path(p))).toBe(false);
    for (const [p, d] of user) expect(files.get(p), p).toStrictEqual(d);
    expect(files.has(datasetV3.MARKER_PATH)).toBe(false);
  });
});

async function expectTasksConsistent(
  store: DatasetStore,
  tasks: readonly string[],
  what: string,
): Promise<void> {
  const info = await datasetV3.readInfo(store);
  expect(await datasetV3.readTasks(store, decodeParquet), what).toStrictEqual([...tasks]);
  expect(info?.total_tasks, what).toBe(tasks.length);
}
