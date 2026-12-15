// SPDX-License-Identifier: Apache-2.0
// WP-303a: phần video của writer v3, chạy trong Node bằng bộ mã hoá giả (Node không có WebCodecs).
// Bố cục, cột `videos/*` của meta/episodes, khối `info` của info.json, hàng đợi mã hoá có trần,
// lỗi bộ mã hoá, đóng mọi `VideoFrame` đúng một lần. Mã hoá thật và LeRobotDataset: T3.1 ở
// tools/spikes/codec (Chrome headless) + tools/compat/tests/test_dataset_v3_video.py.
import * as parquetWasm from 'parquet-wasm';
import { tableFromIPC } from '@uwdata/flechette';
import { describe, expect, it } from 'vitest';
import type { DatasetFrame, DatasetMeta, FrameEnvelope } from '@faibotic/contracts';
import * as datasetV3 from '../src/dataset-v3/index.ts';
import { fakePixels } from './fake-pixels.ts';
import { fakeMp4 } from './fake-mp4.ts';

const encodeParquet = datasetV3.parquetEncoder(parquetWasm);
const NAMES = ['height', 'width', 'channels'];
const META: DatasetMeta = {
  repoId: 'faibotic/video-unit',
  robotType: 'so_follower',
  fps: 30,
  features: {
    action: { dtype: 'float32', shape: [2], names: ['a.pos', 'b.pos'] },
    'observation.state': { dtype: 'float32', shape: [2], names: ['a.pos', 'b.pos'] },
    'observation.images.up': { dtype: 'video', shape: [48, 64, 3], names: NAMES },
    'observation.images.side': { dtype: 'video', shape: [48, 64, 3], names: NAMES },
  },
};
const CAMS = ['up', 'side'] as const;
const STAT_NAMES = ['min', 'max', 'mean', 'std', 'count', 'q01', 'q10', 'q50', 'q90', 'q99'];

/** `VideoFrame` giả: đếm số lần đóng. */
class FakeFrame {
  closes = 0;
  constructor(
    readonly displayWidth = 64,
    readonly displayHeight = 48,
  ) {}
  close(): void {
    this.closes += 1;
  }
}

/** Bộ mã hoá giả: chunk ra ngay trừ khi `hold`; `failAt` khung thì báo lỗi bất đồng bộ. */
class FakeBackend implements datasetV3.VideoBackend {
  hold = false;
  failAt = -1;
  ok = true;
  fullRange: boolean | null = null;
  opened: FakeTrack[] = [];
  supported(): Promise<boolean> {
    return Promise.resolve(this.ok);
  }
  open(cfg: datasetV3.VideoTrackConfig): FakeTrack {
    const t = new FakeTrack(this, cfg);
    this.opened.push(t);
    return t;
  }
  pixels = fakePixels;
}
class FakeTrack implements datasetV3.VideoTrackEncoder {
  indices: number[] = [];
  out = 0;
  error: Error | null = null;
  aborted = false;
  constructor(
    private readonly be: FakeBackend,
    readonly cfg: datasetV3.VideoTrackConfig,
  ) {}
  encode(_f: VideoFrame, index: number): void {
    this.indices.push(index);
    if (index === this.be.failAt) this.error = new Error('giả lỗi');
    if (!this.be.hold) this.out += 1;
  }
  get queue(): number {
    return this.indices.length - this.out;
  }
  get bytes(): number {
    return this.out * 100;
  }
  get fullRange(): boolean | null {
    return this.be.fullRange;
  }
  finish(): Promise<Uint8Array> {
    if (this.error !== null) return Promise.reject(this.error);
    return fakeMp4(this.cfg, this.indices.length, `mp4:${this.cfg.codec}:${this.indices.join()}`);
  }
  abort(): void {
    this.aborted = true;
  }
}

function frameOf(t: number, frames: FakeFrame[]): DatasetFrame {
  const images: Record<string, FrameEnvelope> = {};
  for (const cam of CAMS) {
    const f = new FakeFrame();
    frames.push(f);
    images[`observation.images.${cam}`] = {
      frame: f as unknown as VideoFrame,
      camera: cam,
      tick: t,
      tCaptureMs: t * 33 - 5,
    };
  }
  return {
    values: { action: Float32Array.of(t, -t), 'observation.state': Float32Array.of(t, t) },
    images,
    t: t * 33,
  };
}

function readTable(bytes: Uint8Array | undefined): ReturnType<typeof tableFromIPC> {
  if (bytes === undefined) throw new Error('thiếu file');
  return tableFromIPC(parquetWasm.readParquet(bytes).intoIPCStream(), { useBigInt: true });
}

describe('dataset v3: video (bộ mã hoá giả)', () => {
  it('ghi mp4 mỗi camera, cột videos/* và info đúng LeRobot; đóng mọi khung đúng một lần', async () => {
    const store = new datasetV3.MemoryStore();
    const be = new FakeBackend();
    const w = datasetV3.createV3Writer({ store, encodeParquet, video: be });
    await w.begin(META);
    const frames: FakeFrame[] = [];
    for (const n of [5, 3]) {
      for (let i = 0; i < n; i++) w.addFrame(frameOf(i, frames));
      await w.endEpisode('pick');
    }
    expect(frames.every((f) => f.closes === 1)).toBe(true);
    expect(be.opened.map((t) => t.indices.join())).toStrictEqual([
      '0,1,2,3,4',
      '0,1,2,3,4',
      '0,1,2',
      '0,1,2',
    ]);
    const files = await store.list('videos/');
    expect(files).toStrictEqual([
      'videos/observation.images.side/chunk-000/file-000.mp4',
      'videos/observation.images.side/chunk-000/file-001.mp4',
      'videos/observation.images.up/chunk-000/file-000.mp4',
      'videos/observation.images.up/chunk-000/file-001.mp4',
    ]);
    const ep = readTable(store.files.get('meta/episodes/chunk-000/file-001.parquet'));
    expect(ep.names).toStrictEqual([
      'episode_index',
      'tasks',
      'length',
      'data/chunk_index',
      'data/file_index',
      'dataset_from_index',
      'dataset_to_index',
      'videos/observation.images.up/chunk_index',
      'videos/observation.images.up/file_index',
      'videos/observation.images.up/from_timestamp',
      'videos/observation.images.up/to_timestamp',
      'videos/observation.images.side/chunk_index',
      'videos/observation.images.side/file_index',
      'videos/observation.images.side/from_timestamp',
      'videos/observation.images.side/to_timestamp',
      ...[
        'action',
        'observation.state',
        'observation.images.up',
        'observation.images.side',
        'timestamp',
        'frame_index',
        'episode_index',
        'index',
        'task_index',
      ].flatMap((k) => STAT_NAMES.map((s) => `stats/${k}/${s}`)),
      'meta/episodes/chunk_index',
      'meta/episodes/file_index',
    ]);
    // Ảnh: shape (3, 1, 1) như LeRobot, chia 255; `count` là số khung ImageSampler giữ (0, 6, …).
    expect(
      ep.schema.fields.find((f) => f.name === 'stats/observation.images.up/mean')?.type,
    ).toMatchObject({ typeId: 12 });
    const up = datasetV3.episodeStatsFromTable(ep, 0)?.['observation.images.up'];
    expect(up?.['mean']?.shape).toStrictEqual([3, 1, 1]);
    expect(up?.['count']?.data).toStrictEqual([1]);
    expect(await store.list('.faibotic/frames/')).toStrictEqual([]);
    const stats = datasetV3.parseStatsJson(
      new TextDecoder().decode(store.files.get('meta/stats.json')),
    );
    expect(stats['index']?.['count']?.data).toStrictEqual([8]);
    expect(stats['observation.images.side']?.['count']?.data).toStrictEqual([1 + 1]);
    const row = ep.toArray()[0] as Record<string, unknown>;
    expect(row['videos/observation.images.up/file_index']).toBe(1n);
    expect(row['videos/observation.images.up/from_timestamp']).toBe(0);
    expect(row['videos/observation.images.up/to_timestamp']).toBeCloseTo(3 / 30, 12);
    const data = readTable(store.files.get('data/chunk-000/file-000.parquet'));
    expect(data.names).not.toContain('observation.images.up');
    const info = JSON.parse(new TextDecoder().decode(store.files.get('meta/info.json'))) as {
      video_path: string;
      features: Record<string, { info?: Record<string, unknown> }>;
    };
    expect(info.video_path).toBe(datasetV3.VIDEO_PATH_TEMPLATE);
    expect(info.features['observation.images.up']?.info).toStrictEqual({
      'video.height': 48,
      'video.width': 64,
      'video.codec': 'h264',
      'video.pix_fmt': 'yuv420p',
      'video.fps': 30,
      'video.channels': 3,
      has_audio: false,
      'video.g': 2,
      is_depth_map: false,
    });
    expect(Object.keys(info.features).indexOf('observation.images.side')).toBe(3);
    const handle = await w.finalize();
    expect(handle.files).toContain('videos/observation.images.up/chunk-000/file-001.mp4');
  });

  it('pix_fmt theo dải màu luồng: H.264 dải đầy đủ là yuvj420p, giữ từ episode đầu; AV1 luôn yuv420p', async () => {
    const pixFmt = async (codec: 'h264' | 'av1', ranges: (boolean | null)[]): Promise<unknown> => {
      const store = new datasetV3.MemoryStore();
      const be = new FakeBackend();
      const w = datasetV3.createV3Writer({ store, encodeParquet, video: be });
      await w.begin({ ...META, video: { codec } });
      for (const r of ranges) {
        be.fullRange = r;
        w.addFrame(frameOf(0, []));
        await w.endEpisode('pick');
      }
      const info = JSON.parse(new TextDecoder().decode(store.files.get('meta/info.json'))) as {
        features: Record<string, { info: Record<string, unknown> }>;
      };
      return info.features['observation.images.side']?.info['video.pix_fmt'];
    };
    expect(await pixFmt('h264', [true, false])).toBe('yuvj420p');
    expect(await pixFmt('h264', [false, true])).toBe('yuv420p');
    expect(await pixFmt('h264', [null])).toBe('yuv420p');
    expect(await pixFmt('av1', [true])).toBe('yuv420p');
  });

  it('codec av1 khi chọn; begin trả dataset.codec_unsupported khi không mã hoá được', async () => {
    const be = new FakeBackend();
    const w = datasetV3.createV3Writer({
      store: new datasetV3.MemoryStore(),
      encodeParquet,
      video: be,
    });
    await w.begin({ ...META, video: { codec: 'av1' } });
    w.addFrame(frameOf(0, []));
    expect(be.opened[0]?.cfg).toStrictEqual({ codec: 'av1', width: 64, height: 48, fps: 30 });
    be.ok = false;
    await expect(
      datasetV3
        .createV3Writer({ store: new datasetV3.MemoryStore(), encodeParquet, video: be })
        .begin(META),
    ).rejects.toMatchObject({
      code: 'dataset.codec_unsupported',
      detail: { codec: 'h264', camera: 'up' },
    });
    await expect(
      datasetV3.createV3Writer({ store: new datasetV3.MemoryStore(), encodeParquet }).begin(META),
    ).rejects.toMatchObject({ code: 'dataset.codec_unsupported' });
  });

  it('khung thiếu ảnh, sai camera, sai cỡ: frame_invalid, vẫn đóng khung, episode không hỏng', async () => {
    const w = datasetV3.createV3Writer({
      store: new datasetV3.MemoryStore(),
      encodeParquet,
      video: new FakeBackend(),
    });
    await w.begin(META);
    const imgs = (): Record<string, FrameEnvelope> => ({ ...frameOf(0, []).images });
    const env = (camera: string, w = 64): FrameEnvelope => ({
      frame: new FakeFrame(w, 48) as unknown as VideoFrame,
      camera,
      tick: 0,
      tCaptureMs: 0,
    });
    const values = frameOf(0, []).values;
    const bad: DatasetFrame[] = [
      { values, images: { 'observation.images.up': env('up') }, t: 0 },
      { values, images: { ...imgs(), x: env('x') }, t: 0 },
      { values, images: { ...imgs(), 'observation.images.side': env('side', 32) }, t: 0 },
      { values, images: { ...imgs(), 'observation.images.side': env('up') }, t: 0 },
      { values: { action: values['action'] ?? new Float32Array(2) }, images: imgs(), t: 0 },
      { values, t: 0 },
    ];
    for (const f of bad) {
      expect(() => w.addFrame(f)).toThrow(
        expect.objectContaining({ code: 'dataset.frame_invalid' }),
      );
      for (const e of Object.values(f.images ?? {})) {
        expect((e.frame as unknown as FakeFrame).closes).toBe(1);
      }
    }
    expect(w.status()).toMatchObject({ episodeFrames: 0, error: null });
    w.addFrame(frameOf(1, []));
    expect(await w.endEpisode('x')).toStrictEqual({ index: 0, frames: 1 });
  });

  it('hàng đợi mã hoá chạm trần: dataset.realtime (encode_queue), bỏ episode, không để lại file', async () => {
    const store = new datasetV3.MemoryStore();
    const be = new FakeBackend();
    const w = datasetV3.createV3Writer({ store, encodeParquet, video: be, maxEncodeQueue: 4 });
    await w.begin(META);
    w.addFrame(frameOf(0, []));
    await w.endEpisode('a');
    const before = await store.list('');
    be.hold = true;
    const frames: FakeFrame[] = [];
    for (let i = 0; i < 4; i++) w.addFrame(frameOf(i, frames));
    expect(w.status().encodeQueue).toBe(4);
    let err: unknown;
    try {
      w.addFrame(frameOf(4, frames));
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({
      code: 'dataset.realtime',
      detail: { kind: 'encode_queue', queue: 4 },
    });
    expect(w.status().error).toMatchObject({ code: 'dataset.realtime' });
    expect(() => w.addFrame(frameOf(5, frames))).toThrow(
      expect.objectContaining({ code: 'dataset.realtime' }),
    );
    await expect(w.endEpisode('a')).rejects.toMatchObject({ code: 'dataset.realtime' });
    expect(frames.every((f) => f.closes === 1)).toBe(true);
    w.discardEpisode();
    expect(be.opened.slice(-2).every((t) => t.aborted)).toBe(true);
    expect(w.status()).toMatchObject({ error: null, droppedFrames: 4, episodes: 1 });
    expect(await store.list('')).toStrictEqual(before);
    be.hold = false;
    w.addFrame(frameOf(0, []));
    expect(await w.endEpisode('a')).toStrictEqual({ index: 1, frames: 1 });
  });

  it('bộ mã hoá lỗi giữa chừng: status báo encode_failed, endEpisode từ chối, episode sau ghi được', async () => {
    const store = new datasetV3.MemoryStore();
    const be = new FakeBackend();
    const w = datasetV3.createV3Writer({ store, encodeParquet, video: be });
    await w.begin(META);
    be.failAt = 2;
    for (let i = 0; i < 2; i++) w.addFrame(frameOf(i, []));
    expect(() => w.addFrame(frameOf(2, []))).toThrow(
      expect.objectContaining({ code: 'dataset.encode_failed' }),
    );
    expect(w.status().error).toMatchObject({ code: 'dataset.encode_failed' });
    await expect(w.endEpisode('a')).rejects.toMatchObject({ code: 'dataset.encode_failed' });
    w.discardEpisode();
    be.failAt = -1;
    w.addFrame(frameOf(0, []));
    expect(await w.endEpisode('a')).toStrictEqual({ index: 0, frames: 1 });
    expect(await store.list('videos/')).toHaveLength(2);
  });

  it('kho lỗi khi chốt: episode bị bỏ, không để lại file, episode sau nhận lại chỉ số', async () => {
    const store = new datasetV3.MemoryStore();
    const w = datasetV3.createV3Writer({ store, encodeParquet, video: new FakeBackend() });
    await w.begin(META);
    const real = store.write.bind(store);
    store.write = (p, d) =>
      p.startsWith('meta/episodes')
        ? Promise.reject(new DOMException('full', 'QuotaExceededError'))
        : real(p, d);
    w.addFrame(frameOf(0, []));
    await expect(w.endEpisode('a')).rejects.toMatchObject({ code: 'dataset.quota' });
    expect(await datasetV3.datasetFiles(store)).toStrictEqual([]);
    expect(w.status()).toMatchObject({ open: false, droppedFrames: 1, episodes: 0 });
    store.write = real;
    w.addFrame(frameOf(0, []));
    expect(await w.endEpisode('a')).toStrictEqual({ index: 0, frames: 1 });
  });

  it('đặc trưng video sai tên hoặc shape: meta_invalid', async () => {
    const mk = (key: string, shape: number[]): Promise<unknown> =>
      datasetV3
        .createV3Writer({
          store: new datasetV3.MemoryStore(),
          encodeParquet,
          video: new FakeBackend(),
        })
        .begin({
          ...META,
          features: {
            action: META.features['action'] ?? { dtype: 'float32', shape: [1], names: null },
            [key]: { dtype: 'video', shape, names: NAMES },
          },
        });
    await expect(mk('images.up', [48, 64, 3])).rejects.toMatchObject({
      code: 'dataset.meta_invalid',
    });
    await expect(mk('observation.images.up', [48, 64, 4])).rejects.toMatchObject({
      code: 'dataset.meta_invalid',
    });
    await expect(mk('observation.images.up', [47, 64, 3])).rejects.toMatchObject({
      code: 'dataset.meta_invalid',
    });
  });
});
