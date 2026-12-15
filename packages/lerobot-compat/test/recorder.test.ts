// SPDX-License-Identifier: Apache-2.0
// Recorder (WP-303b) trong Node: cổng ghi và cổng camera trong bộ nhớ, bộ mã hoá video giả, kho bộ nhớ.
// Kiểm T3.11 phần recorder: số hàng = số tick, dùng lại khung khi camera trả null, bỏ episode khi ảnh cũ,
// thiếu ghép, bộ mã hoá lỗi hoặc runtime bỏ; bỏ episode không để lại file; mọi khung đóng đúng một lần.
/// <reference types="node" />
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as parquetWasm from 'parquet-wasm';
import type {
  CameraTakeReply,
  CameraTakeRequest,
  ContractError,
  DatasetBeginOptions,
  DatasetMeta,
  DatasetWriter,
  FrameEnvelope,
  RecordLinkFromRecorder,
  RecordLinkToRecorder,
  StorageStatus,
} from '@faibotic/contracts';
import { RECORD_LINK_VERSION } from '@faibotic/contracts';
import { tableFromIPC } from '@uwdata/flechette';
import { describe, expect, it } from 'vitest';
import * as datasetV3 from '../src/dataset-v3/index.ts';
import { createRecorder } from '../src/recorder/index.ts';
import { openWriter } from '../src/recorder/recorder.ts';
import { fakePixels } from './fake-pixels.ts';
import { FsStore } from './fs-store.ts';
import { fakeMp4, fakeMp4Tag } from './fake-mp4.ts';

const encodeParquet = datasetV3.parquetEncoder(parquetWasm);
const FPS = 30;
const PERIOD = 1000 / FPS;

const allFrames: FakeFrame[] = [];
class FakeFrame {
  closes = 0;
  readonly displayWidth = 64;
  readonly displayHeight = 48;
  /** Hạt giống ảnh (`fakePixels`), và camera, để Python dựng lại đúng khung (T3.3). */
  constructor(
    readonly seed = 0,
    readonly cam = '',
  ) {
    allFrames.push(this);
  }
  clone(): FakeFrame {
    if (this.closes > 0) throw new Error('clone khung đã đóng');
    return new FakeFrame(this.seed, this.cam);
  }
  close(): void {
    this.closes += 1;
  }
}

class FakeTrack implements datasetV3.VideoTrackEncoder {
  n = 0;
  error: Error | null = null;
  readonly fullRange = null;
  constructor(
    private readonly be: FakeBackend,
    private readonly cfg: datasetV3.VideoTrackConfig,
  ) {}
  encode(_f: VideoFrame, index: number): void {
    this.n += 1;
    if (index === this.be.failAt) this.error = new Error('giả lỗi');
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
class FakeBackend implements datasetV3.VideoBackend {
  failAt = -1;
  supported(): Promise<boolean> {
    return Promise.resolve(true);
  }
  open(cfg: datasetV3.VideoTrackConfig): FakeTrack {
    return new FakeTrack(this, cfg);
  }
  pixels: (f: VideoFrame) => ReturnType<typeof fakePixels> = fakePixels;
}

/** Cặp cổng trong bộ nhớ, giao bằng microtask như MessagePort. */
function pair<A, B>(): [
  { postMessage(m: A): void; onmessage: ((ev: { data: B }) => void) | null },
  { postMessage(m: B): void; onmessage: ((ev: { data: A }) => void) | null },
] {
  const a = { onmessage: null as ((ev: { data: B }) => void) | null, postMessage: (_m: A) => {} };
  const b = { onmessage: null as ((ev: { data: A }) => void) | null, postMessage: (_m: B) => {} };
  a.postMessage = (m: A) => queueMicrotask(() => b.onmessage?.({ data: m }));
  b.postMessage = (m: B) => queueMicrotask(() => a.onmessage?.({ data: m }));
  return [a, b];
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

const NAMES = ['a.pos', 'b.pos'];
const video = {
  dtype: 'video',
  shape: [48, 64, 3],
  names: ['height', 'width', 'channels'],
} as const;
const META: DatasetMeta = {
  repoId: 'local/rec',
  robotType: 'so_follower',
  fps: FPS,
  features: {
    action: { dtype: 'float32', shape: [2], names: NAMES },
    'observation.state': { dtype: 'float32', shape: [2], names: NAMES },
    'observation.images.up': video,
    'observation.images.side': video,
  },
};
const CAMS = ['up', 'side'];

function setup(opts: { cameras?: boolean } = {}) {
  const withCams = opts.cameras ?? true;
  const [rt, recPort] = pair<RecordLinkToRecorder, RecordLinkFromRecorder>();
  const [recCam, cam] = pair<CameraTakeRequest, CameraTakeReply>();
  const store = new datasetV3.MemoryStore();
  const be = new FakeBackend();
  let timers = 0;
  const beats: (() => void)[] = [];
  const recorder = createRecorder({
    link: recPort,
    camera: recCam,
    store: () => Promise.resolve(store),
    encodeParquet,
    decodeParquet: datasetV3.parquetDecoder(parquetWasm),
    video: be,
    every: (ms, fn) => {
      timers = ms;
      beats.push(fn);
      return () => beats.splice(beats.indexOf(fn), 1);
    },
  });
  const inbox: RecordLinkFromRecorder[] = [];
  rt.onmessage = (ev) => inbox.push(ev.data);
  // Camera giả: lag theo camera, `null` khi `skip` có tick đó.
  const camCfg = {
    lagMs: 5,
    lagBy: {} as Record<string, number>,
    skip: new Set<number>(),
    silent: new Set<number>(),
  };
  cam.onmessage = (ev) => {
    const r = ev.data;
    if (camCfg.silent.has(r.tick)) return;
    const frames: Record<string, FrameEnvelope | null> = {};
    for (const c of r.cameras) {
      frames[c] = camCfg.skip.has(r.tick)
        ? null
        : {
            frame: new FakeFrame(r.tick * 2 + CAMS.indexOf(c), c) as unknown as VideoFrame,
            camera: c,
            tick: r.tick,
            tCaptureMs: r.t - (camCfg.lagBy[c] ?? camCfg.lagMs),
          };
    }
    cam.postMessage({ type: 'taken', tick: r.tick, frames });
  };
  let seq = 0;
  const cmd = async (m: Record<string, unknown>): Promise<RecordLinkFromRecorder> => {
    const s = ++seq;
    rt.postMessage({ ...m, seq: s } as RecordLinkToRecorder);
    for (let i = 0; i < 50; i++) {
      await settle();
      const a = inbox.find((x) => x.type === 'ack' && x.seq === s);
      if (a) return a;
    }
    throw new Error(`không có ack cho ${String(m['type'])}`);
  };
  let tick = 0;
  const step = async (o: { sample?: boolean } = {}): Promise<void> => {
    const t = 1000 + tick * PERIOD;
    rt.postMessage({ type: 'tick', tick, t });
    await settle();
    if (o.sample !== false) {
      rt.postMessage({
        type: 'sample',
        tick,
        t,
        state: Float32Array.of(tick, -tick),
        action: Float32Array.of(tick + 0.5, 1),
        held: 0,
      });
    }
    await settle();
    tick += 1;
  };
  const meta = withCams
    ? META
    : {
        ...META,
        features: {
          action: META.features['action'],
          'observation.state': META.features['observation.state'],
        },
      };
  const openDs = (): Promise<RecordLinkFromRecorder> =>
    cmd({
      type: 'open',
      version: RECORD_LINK_VERSION,
      meta,
      cameras: withCams ? CAMS : [],
      resume: false,
    });
  const aborts = (): ContractError[] => inbox.flatMap((m) => (m.type === 'abort' ? [m.error] : []));
  return {
    store,
    be,
    recorder,
    inbox,
    cmd,
    step,
    tickNow: () => tick,
    openDs,
    camCfg,
    aborts,
    beats,
    timers: () => timers,
  };
}

const rowsOf = async (store: datasetV3.MemoryStore, path: string): Promise<number> => {
  const data = await store.read(path);
  if (data === null) throw new Error(`thiếu ${path}`);
  return tableFromIPC(parquetWasm.readParquet(data).intoIPCStream()).numRows;
};

describe('recorder (WP-303b)', () => {
  it('T3.11a: số hàng parquet = số khung mỗi video = số tick; status 4 Hz; khung đóng đúng một lần', async () => {
    allFrames.length = 0;
    const s = setup();
    expect(await s.openDs()).toMatchObject({ ok: true });
    expect(s.timers()).toBe(250);
    for (let e = 0; e < 3; e++) {
      expect(await s.cmd({ type: 'episode.begin', task: 'pick' })).toMatchObject({
        ok: true,
        episode: { index: e, frames: 0 },
      });
      for (let i = 0; i < 10 + e; i++) await s.step();
      await s.step({ sample: false }); // dừng giữa tick: mốc không có mẫu bị bỏ
      expect(await s.cmd({ type: 'episode.end' })).toMatchObject({
        ok: true,
        episode: { index: e, frames: 10 + e },
      });
      for (const c of CAMS) {
        const mp4 = await s.store.read(`videos/observation.images.${c}/chunk-000/file-00${e}.mp4`);
        expect(fakeMp4Tag(mp4)).toBe(`mp4:${10 + e}`);
      }
      expect(await rowsOf(s.store, `data/chunk-000/file-00${e}.parquet`)).toBe(10 + e);
    }
    s.beats[0]?.();
    await settle();
    const st = s.inbox.filter((m) => m.type === 'status').at(-1);
    expect(st).toMatchObject({ status: { episodes: 3, totalFrames: 33, imageLagP95Ms: null } });
    expect(await s.cmd({ type: 'finalize' })).toMatchObject({
      ok: true,
      dataset: { totalEpisodes: 3 },
    });
    await settle();
    expect(allFrames.length).toBeGreaterThan(0);
    expect(allFrames.filter((f) => f.closes !== 1)).toHaveLength(0);
    expect(s.aborts()).toHaveLength(0);
  });

  it('T3.3 trên dataset recorder ghi: stats khớp khung thật writer nhận, ghi bộ ca cho pytest (COMPAT_CASES_DIR)', async () => {
    const s = setup();
    // Ghi lại hạt giống của các khung writer đọc ảnh (chỉ khung ImageSampler giữ), theo camera.
    const seen: Record<string, number[]> = { up: [], side: [] };
    s.be.pixels = (f: VideoFrame) => {
      const ff = f as unknown as FakeFrame;
      seen[ff.cam]?.push(ff.seed);
      return fakePixels(f);
    };
    await s.openDs();
    const seeds: number[][][] = [];
    const plan = [110, 3, 25];
    for (const [e, n] of plan.entries()) {
      seen['up'] = [];
      seen['side'] = [];
      await s.cmd({ type: 'episode.begin', task: e === 1 ? 'place' : 'pick' });
      const t0 = s.tickNow();
      // Episode 2: camera trả null ở khung 6 (được lấy mẫu): writer nhận bản sao khung 5.
      if (e === 2) s.camCfg.skip.add(t0 + 6);
      for (let i = 0; i < n; i++) await s.step();
      expect(await s.cmd({ type: 'episode.end' })).toMatchObject({
        ok: true,
        episode: { frames: n },
      });
      // Hạt giống của mọi khung (Python dựng lại cả episode); khung đã đọc phải trùng.
      const all = CAMS.map((_, c) =>
        Array.from({ length: n }, (_, i) => (t0 + (e === 2 && i === 6 ? 5 : i)) * 2 + c),
      );
      CAMS.forEach((name, c) =>
        expect(seen[name]).toStrictEqual(all[c]?.filter((_, i) => i % datasetV3.SAMPLE_STEP === 0)),
      );
      seeds.push(all);
    }
    await s.cmd({ type: 'finalize' });
    const stats = await datasetV3.readStats(s.store);
    expect(datasetV3.statsFrames(stats)).toBe(138);
    // count ảnh là số khung ImageSampler giữ: 0, 6, 12, … (19 + 1 + 5).
    expect(stats?.['observation.images.up']?.['count']?.data).toStrictEqual([19 + 1 + 5]);
    const dir = process.env['COMPAT_CASES_DIR'];
    if (dir === undefined || dir === '') return;
    const root = join(dir, 'dataset-v3-stats-recorder');
    rmSync(root, { recursive: true, force: true });
    const fs = new FsStore(join(root, 'dataset'));
    for (const [p, d] of s.store.files) await fs.write(p, d);
    writeFileSync(
      join(root, 'source.json'),
      JSON.stringify({
        cameras: CAMS.map((c) => `observation.images.${c}`),
        seeds,
        resumeAt: null,
      }),
    );
  });

  it('kho không đủ chỗ cho 60 s ghi: episode.begin trả dataset.quota, không mở episode; đủ chỗ thì mở', async () => {
    const s = setup();
    let free = 0;
    (s.store as datasetV3.MemoryStore & { status?: () => Promise<StorageStatus> }).status = () =>
      Promise.resolve({ usageBytes: 1_000_000, quotaBytes: 1_000_000 + free, persisted: true });
    await s.openDs();
    // 2 camera: (2·250000/30 + 56) B/khung × 30 fps ≈ 502 kB/s video + parquet; ×1,5 × 60 s ≈ 45 MB.
    free = 30_000_000;
    const r = await s.cmd({ type: 'episode.begin', task: 'pick' });
    expect(r).toMatchObject({
      ok: false,
      error: { code: 'dataset.quota', detail: { reason: 'insufficient_space', minSeconds: 60 } },
    });
    const secs = r.type === 'ack' && !r.ok ? Number(r.error.detail?.['seconds']) : -1;
    expect(secs).toBeGreaterThan(30);
    expect(secs).toBeLessThan(60);
    free = 100_000_000;
    expect(await s.cmd({ type: 'episode.begin', task: 'pick' })).toMatchObject({
      ok: true,
      episode: { index: 0 },
    });
  });

  it('kho giữ lại minFreeBytes (OPFS 500 MB): còn 520 MB thì episode.begin bị từ chối', async () => {
    const s = setup();
    let free = 520 * 1024 * 1024;
    Object.assign(s.store, {
      minFreeBytes: datasetV3.DEFAULT_MIN_FREE_BYTES,
      status: () => Promise.resolve({ usageBytes: 0, quotaBytes: free, persisted: true }),
    });
    await s.openDs();
    expect(await s.cmd({ type: 'episode.begin', task: 'pick' })).toMatchObject({
      ok: false,
      error: { code: 'dataset.quota', detail: { reason: 'insufficient_space' } },
    });
    free = datasetV3.DEFAULT_MIN_FREE_BYTES + 100_000_000;
    expect(await s.cmd({ type: 'episode.begin', task: 'pick' })).toMatchObject({ ok: true });
  });

  it('camera trả null: dùng lại khung trước, reusedImages tăng, đủ hàng', async () => {
    allFrames.length = 0;
    const s = setup();
    await s.openDs();
    await s.cmd({ type: 'episode.begin', task: 'pick' });
    s.camCfg.skip.add(2);
    for (let i = 0; i < 5; i++) await s.step();
    s.beats[0]?.();
    await settle();
    const st = s.inbox.filter((m) => m.type === 'status').at(-1);
    expect(st).toMatchObject({ status: { reusedImages: 1 } });
    expect(st?.type === 'status' ? st.status.imageLagP95Ms : null).toBeCloseTo(5 + PERIOD, 6);
    expect(await s.cmd({ type: 'episode.end' })).toMatchObject({
      ok: true,
      episode: { frames: 5 },
    });
    await settle();
    expect(allFrames.filter((f) => f.closes !== 1)).toHaveLength(0);
  });

  it('T3.11d: ảnh cũ quá 3 chu kỳ: abort camera_stale, không file, episode sau nhận lại chỉ số; 50 ms thì không bỏ', async () => {
    allFrames.length = 0;
    const s = setup();
    await s.openDs();
    await s.cmd({ type: 'episode.begin', task: 'pick' });
    await s.step();
    for (const t of [1, 2]) s.camCfg.skip.add(t); // 2 tick không khung mới: lệch 5 + 66,7 ms, vẫn giữ
    await s.step();
    await s.step();
    expect(s.aborts()).toHaveLength(0);
    for (const t of [3, 4, 5]) s.camCfg.skip.add(t); // ngừng khoảng 150 ms
    for (let i = 0; i < 3; i++) await s.step();
    expect(s.aborts()).toMatchObject([
      { code: 'dataset.realtime', detail: { kind: 'camera_stale' } },
    ]);
    expect(await datasetV3.datasetFiles(s.store)).toStrictEqual([]);
    expect(await s.cmd({ type: 'episode.end' })).toMatchObject({ ok: false });
    expect(await s.cmd({ type: 'episode.begin', task: 'pick' })).toMatchObject({
      ok: true,
      episode: { index: 0 },
    });
    await s.step();
    expect(await s.cmd({ type: 'episode.end' })).toMatchObject({
      ok: true,
      episode: { index: 0, frames: 1 },
    });
    await settle();
    expect(allFrames.filter((f) => f.closes !== 1)).toHaveLength(0);
  });

  for (const stale of ['up', 'side']) {
    it(`2 camera, camera '${stale}' cũ quá ngưỡng giữa tick: bỏ episode, mọi khung (cả clone) đóng đúng một lần`, async () => {
      allFrames.length = 0;
      const s = setup();
      await s.openDs();
      await s.cmd({ type: 'episode.begin', task: 'pick' });
      await s.step();
      await s.step();
      s.camCfg.lagBy[stale] = 200;
      await s.step();
      expect(s.aborts()).toMatchObject([
        { code: 'dataset.realtime', detail: { kind: 'camera_stale', camera: stale } },
      ]);
      await s.step(); // khung đến sau khi bỏ cũng được đóng
      await settle();
      expect(await datasetV3.datasetFiles(s.store)).toStrictEqual([]);
      expect(allFrames.length).toBeGreaterThan(6);
      expect(allFrames.filter((f) => f.closes !== 1)).toHaveLength(0);
    });
  }

  it('T3.11e: episode.discard (runtime.throttled) không để lại file, episode sau nhận đúng chỉ số vừa bỏ', async () => {
    allFrames.length = 0;
    const s = setup();
    await s.openDs();
    await s.cmd({ type: 'episode.begin', task: 'a' });
    await s.step();
    await s.cmd({ type: 'episode.end' });
    const before = await s.store.list('');
    await s.cmd({ type: 'episode.begin', task: 'b' });
    for (let i = 0; i < 4; i++) await s.step();
    expect(
      await s.cmd({ type: 'episode.discard', reason: { code: 'runtime.throttled', message: 'x' } }),
    ).toMatchObject({ ok: true });
    expect(await s.cmd({ type: 'episode.discard' })).toMatchObject({ ok: true }); // gọi thừa không lỗi
    expect(await s.store.list('')).toStrictEqual(before);
    expect(await s.cmd({ type: 'episode.begin', task: 'b' })).toMatchObject({
      episode: { index: 1 },
    });
    await s.step();
    expect(await s.cmd({ type: 'episode.end' })).toMatchObject({ ok: true, episode: { index: 1 } });
    await settle();
    expect(allFrames.filter((f) => f.closes !== 1)).toHaveLength(0);
  });

  it('bộ mã hoá lỗi: abort dataset.encode_failed và writer đã discard (episode sau ghi được)', async () => {
    const s = setup();
    await s.openDs();
    s.be.failAt = 2;
    await s.cmd({ type: 'episode.begin', task: 'a' });
    for (let i = 0; i < 4; i++) await s.step();
    expect(s.aborts()).toMatchObject([{ code: 'dataset.encode_failed' }]);
    s.be.failAt = -1;
    await s.cmd({ type: 'episode.begin', task: 'a' });
    await s.step();
    expect(await s.cmd({ type: 'episode.end' })).toMatchObject({
      ok: true,
      episode: { index: 0, frames: 1 },
    });
  });

  it('thiếu ghép quá một chu kỳ: abort dataset.realtime join', async () => {
    const s = setup();
    await s.openDs();
    await s.cmd({ type: 'episode.begin', task: 'a' });
    s.camCfg.silent.add(1);
    for (let i = 0; i < 4; i++) await s.step();
    expect(s.aborts()).toMatchObject([
      { code: 'dataset.realtime', detail: { kind: 'join', tick: 1 } },
    ]);
  });

  it('không camera: ghép theo mẫu; open sai phiên bản bị từ chối', async () => {
    const s = setup({ cameras: false });
    expect(
      await s.cmd({ type: 'open', version: 99, meta: META, cameras: CAMS, resume: false }),
    ).toMatchObject({
      ok: false,
      error: { code: 'dataset.state' },
    });
    expect(await s.openDs()).toMatchObject({ ok: true });
    await s.cmd({ type: 'episode.begin', task: 'a' });
    for (let i = 0; i < 3; i++) await s.step();
    expect(await s.cmd({ type: 'episode.end' })).toMatchObject({
      ok: true,
      episode: { frames: 3 },
    });
    expect(await s.store.list('videos/')).toStrictEqual([]);
  });

  it('C9 v0.2: open resume nối sau episode đã chốt, ack mang dataset; không resume vào kho có dataset bị từ chối', async () => {
    const s = setup({ cameras: false });
    await s.openDs();
    await s.cmd({ type: 'episode.begin', task: 'a' });
    for (let i = 0; i < 3; i++) await s.step();
    await s.cmd({ type: 'episode.end' });
    await s.cmd({ type: 'finalize' });
    expect(await s.openDs()).toMatchObject({
      ok: false,
      error: { code: 'dataset.state', detail: { reason: 'exists' } },
    });
    const meta = {
      ...META,
      features: {
        action: META.features['action'],
        'observation.state': META.features['observation.state'],
      },
    };
    expect(
      await s.cmd({ type: 'open', version: RECORD_LINK_VERSION, meta, cameras: [], resume: true }),
    ).toMatchObject({
      ok: true,
      dataset: { totalEpisodes: 1, totalFrames: 3, recovery: { state: 'clean', episodes: 1 } },
    });
    expect(await s.cmd({ type: 'episode.begin', task: 'b' })).toMatchObject({
      ok: true,
      episode: { index: 1 },
    });
  });

  it('C9 v0.2: recorder gọi open khi writer có, không có thì begin (writer bản 2) và ack không mang dataset', async () => {
    const meta = {
      ...META,
      features: { action: META.features['action'] },
    } as DatasetMeta;
    const w = datasetV3.createV3Writer({ store: new datasetV3.MemoryStore(), encodeParquet });
    const calls: string[] = [];
    const wrap = (x: DatasetWriter, withOpen: boolean): DatasetWriter => ({
      begin: (m, o) => (calls.push('begin'), x.begin(m, o)),
      ...(withOpen
        ? { open: (m: DatasetMeta, o?: DatasetBeginOptions) => (calls.push('open'), w.open(m, o)) }
        : {}),
      addFrame: (f) => x.addFrame(f),
      endEpisode: (t) => x.endEpisode(t),
      discardEpisode: () => x.discardEpisode(),
      status: () => x.status(),
      finalize: () => x.finalize(),
    });
    expect(await openWriter(wrap(w, true), meta, { resume: false })).toMatchObject({
      repoId: meta.repoId,
      totalEpisodes: 0,
      recovery: { state: 'empty' },
    });
    const w2 = datasetV3.createV3Writer({ store: new datasetV3.MemoryStore(), encodeParquet });
    expect(await openWriter(wrap(w2, false), meta, { resume: false })).toBeNull();
    expect(w2.status().episodes).toBe(0);
    expect(calls).toStrictEqual(['open', 'begin']);
  });
});
