// SPDX-License-Identifier: Apache-2.0
// TM.13: dataset LeRobot v3.0 của Faibot M1 v0.5 (15 khớp, nhiều camera). Quy ước meta (`v0_6_1.m1DatasetMeta`,
// `checkM1Info`), ghi bằng writer v3 rồi đọc lại (`readM1Dataset`), ghi tiếp, và bộ ca cho LeRobot Python
// (`tools/compat/tests/test_dataset_v3_m1.py`, qua COMPAT_CASES_DIR; mp4 H.264 thật bằng ffmpeg).
/// <reference types="node" />
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as parquetWasm from 'parquet-wasm';
import { describe, expect, it } from 'vitest';
import type { DatasetFrame, DatasetMeta, DatasetStore, FeatureDef } from '@faibotic/contracts';
import { v0_6_1 } from '../src/index.ts';
import * as datasetV3 from '../src/dataset-v3/index.ts';
import { lcg } from './cases.ts';
import { fakePixels } from './fake-pixels.ts';
import { ffmpegVideo, hasFfmpeg } from './ffmpeg-video.ts';
import { FsStore } from './fs-store.ts';
import { fakeMp4 } from './fake-mp4.ts';

const encodeParquet = datasetV3.parquetEncoder(parquetWasm);
const decodeParquet = datasetV3.parquetDecoder(parquetWasm);
const { m1DatasetMeta, checkM1Info, checkM1Meta, M1DatasetError } = v0_6_1;

/**
 * Thứ tự `spec.all_joint_names()` của SDK M1, viết tay (không suy ra từ mã đang kiểm); trùng `M1_JOINTS` của hal.
 * Gói này không được nhập hal hay runtime (ranh giới phụ thuộc): phép so với `M1_JOINTS` và với meta runtime dựng
 * cho follower `faibot_m1` thuộc test của runtime, khi mở khoá ghi dataset với M1.
 */
const SPEC_ORDER = [
  'left_pan',
  'left_shoulder',
  'left_elbow',
  'left_wrist_flex',
  'left_wrist_yaw',
  'left_wrist_roll',
  'left_gripper',
  'right_pan',
  'right_shoulder',
  'right_elbow',
  'right_wrist_flex',
  'right_wrist_yaw',
  'right_wrist_roll',
  'right_gripper',
  'lift',
];
const CAMERAS = [
  { name: 'head', width: 64, height: 48 },
  { name: 'left_wrist', width: 48, height: 32 },
  { name: 'right_wrist', width: 48, height: 32 },
] as const;
const META = m1DatasetMeta({ repoId: 'faibotic/compat-m1', fps: 30, cameras: CAMERAS });
/** Episode: số khung và task (có episode 1 khung, task lặp lại). */
const EPISODES: readonly [number, string][] = [
  [40, 'Gắp khối đỏ bằng hai tay'],
  [1, 'Đưa khối sang tay phải'],
  [65, 'Gắp khối đỏ bằng hai tay'],
];

class FakeFrame {
  constructor(
    readonly displayWidth: number,
    readonly displayHeight: number,
    readonly seed: number,
  ) {}
  close(): void {}
}

/** Bộ mã hoá giả cho test đơn vị (không cần ffmpeg): mp4 cấu trúc thật, khung giả (`fakeMp4`). */
const fakeVideo: datasetV3.VideoBackend = {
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

const EMIT = (process.env['COMPAT_CASES_DIR'] ?? '') !== '';

const seedOf = (ep: number, i: number, cam: number): number => ep * 7 + i * 3 + cam * 101;

/** Một hàng 15 số theo đơn vị M1: khớp quay độ, kẹp 0–100, lift % hành trình. */
function row(rnd: () => number): Float32Array {
  return Float32Array.from(SPEC_ORDER, (j) => {
    if (j === 'lift') return 25 + rnd() * 50;
    if (j.endsWith('_gripper')) return rnd() * 100;
    return (rnd() - 0.5) * 300;
  });
}

interface Written {
  /** `[action, state]` từng khung, theo thứ tự ghi. */
  readonly frames: number[][][];
  /** `seeds[ep][cam][i]`. */
  readonly seeds: number[][][];
}

/** Ghi `episodes` (bắt đầu ở episode `first`) vào writer đã mở. */
async function writeEpisodes(
  w: datasetV3.V3Writer,
  episodes: readonly [number, string][],
  first: number,
  seed: number,
  meta: DatasetMeta = META,
): Promise<Written> {
  const rnd = lcg(seed);
  const frames: number[][][] = [];
  const seeds: number[][][] = [];
  const cams = Object.entries(meta.features).filter(([, f]) => f.dtype === 'video');
  for (const [k, [n, task]] of episodes.entries()) {
    const ep = first + k;
    const epSeeds: number[][] = cams.map(() => []);
    for (let i = 0; i < n; i++) {
      const action = row(rnd);
      const state = row(rnd);
      frames.push([Array.from(action), Array.from(state)]);
      const images: NonNullable<DatasetFrame['images']> = Object.fromEntries(
        cams.map(([key, f], c) => {
          const s = seedOf(ep, i, c);
          epSeeds[c]?.push(s);
          const [h = 0, wd = 0] = f.shape;
          const frame = new FakeFrame(wd, h, s) as unknown as VideoFrame;
          return [key, { frame, camera: key.slice(19), tick: i, tCaptureMs: i * 33 }];
        }),
      );
      w.addFrame({ values: { action, 'observation.state': state }, images, t: i * 33 });
    }
    await w.endEpisode(task);
    seeds.push(epSeeds);
  }
  return { frames, seeds };
}

async function writeSample(
  store: DatasetStore,
  video: datasetV3.VideoBackend = fakeVideo,
): Promise<Written> {
  const w = datasetV3.createV3Writer({ store, encodeParquet, video });
  await w.begin(META);
  const out = await writeEpisodes(w, EPISODES, 0, 1313);
  await w.finalize();
  return out;
}

const bits = (a: Float32Array): number[] => Array.from(new Uint32Array(a.slice().buffer));

describe('TM.13 dataset M1: meta', () => {
  it('names theo đúng thứ tự spec.all_joint_names(), robot_type faibot_m1, shape 15, camera theo cấu hình', () => {
    expect(v0_6_1.M1_DATASET_JOINTS).toStrictEqual(SPEC_ORDER);
    expect(v0_6_1.M1_DATASET_NAMES).toStrictEqual(SPEC_ORDER.map((j) => `${j}.pos`));
    expect(META.robotType).toBe('faibot_m1');
    expect(Object.keys(META.features)).toStrictEqual([
      'action',
      'observation.state',
      'observation.images.head',
      'observation.images.left_wrist',
      'observation.images.right_wrist',
    ]);
    const names = SPEC_ORDER.map((j) => `${j}.pos`);
    expect(META.features['action']).toStrictEqual({ dtype: 'float32', shape: [15], names });
    expect(META.features['observation.state']).toStrictEqual({
      dtype: 'float32',
      shape: [15],
      names,
    });
    expect(META.features['observation.images.left_wrist']).toStrictEqual({
      dtype: 'video',
      shape: [32, 48, 3],
      names: ['height', 'width', 'channels'],
    });
    // Dataset chỉ có khớp vẫn hợp lệ; thứ tự camera giữ theo cấu hình.
    const two = m1DatasetMeta({
      repoId: 'x/y',
      fps: 15,
      cameras: [CAMERAS[2], CAMERAS[0]],
    });
    expect(Object.keys(two.features).slice(2)).toStrictEqual([
      'observation.images.right_wrist',
      'observation.images.head',
    ]);
    expect(checkM1Meta(m1DatasetMeta({ repoId: 'x/y', fps: 30, cameras: [] }))).toStrictEqual({
      fps: 30,
      cameras: [],
    });
  });

  it('đơn vị: khớp quay độ, kẹp phần trăm mở, lift phần trăm hành trình', () => {
    const u = v0_6_1.M1_JOINT_UNITS;
    expect(Object.keys(u)).toStrictEqual(SPEC_ORDER);
    expect(u['left_shoulder']).toBe('deg');
    expect(u['right_wrist_roll']).toBe('deg');
    expect(u['left_gripper']).toBe('percent_open');
    expect(u['right_gripper']).toBe('percent_open');
    expect(u['lift']).toBe('percent_travel');
    expect(Object.values(u).filter((x) => x === 'deg')).toHaveLength(12);
  });

  it('m1DatasetMeta từ chối camera trùng tên hoặc tên lạ', () => {
    const cam = { name: 'head', width: 64, height: 48 };
    expect(() => m1DatasetMeta({ repoId: 'x/y', fps: 30, cameras: [cam, cam] })).toThrow(
      M1DatasetError,
    );
    expect(() =>
      m1DatasetMeta({ repoId: 'x/y', fps: 30, cameras: [{ ...cam, name: 'a/b' }] }),
    ).toThrow(M1DatasetError);
    expect(() =>
      m1DatasetMeta({ repoId: 'x/y', fps: 30, cameras: [{ ...cam, name: '' }] }),
    ).toThrow(M1DatasetError);
  });

  it('checkM1Meta nhận meta chuẩn, từ chối mọi lệch quy ước', () => {
    expect(checkM1Meta(META)).toStrictEqual({ fps: 30, cameras: CAMERAS.map((c) => ({ ...c })) });
    const names = [...v0_6_1.M1_DATASET_NAMES];
    const swap = [...names];
    [swap[0], swap[6]] = [swap[6] as string, swap[0] as string];
    const liftFirst = [names[12] as string, ...names.slice(0, 12)];
    const vec = (o: Partial<FeatureDef>): FeatureDef => ({
      dtype: 'float32',
      shape: [15],
      names,
      ...o,
    });
    const video = META.features['observation.images.head'] as FeatureDef;
    const cases: [string, Partial<DatasetMeta>, string][] = [
      ['robot_type SO-101', { robotType: 'so_follower' }, 'robot_type'],
      ['fps 0', { fps: 0 }, 'fps'],
      ['fps lẻ', { fps: 29.97 }, 'fps'],
    ];
    const feat: [string, Record<string, FeatureDef | undefined>, string][] = [
      ['đổi chỗ tay trái/phải', { action: vec({ names: swap }) }, 'action'],
      ['lift đứng đầu', { 'observation.state': vec({ names: liftFirst }) }, 'observation.state'],
      ['thiếu .pos', { action: vec({ names: SPEC_ORDER }) }, 'action'],
      ['12 khớp', { action: vec({ shape: [12], names: names.slice(0, 12) }) }, 'action'],
      ['shape 14', { action: vec({ shape: [14] }) }, 'action'],
      ['names null', { action: vec({ names: null }) }, 'action'],
      ['float64', { 'observation.state': vec({ dtype: 'float64' }) }, 'observation.state'],
      ['state lệch action', { 'observation.state': vec({ names: swap }) }, 'observation.state'],
      ['thiếu state', { 'observation.state': undefined }, 'observation.state'],
      ['cột lạ', { 'observation.effort': vec({}) }, 'observation.effort'],
      ['video ngoài observation.images', { 'observation.depth': video }, 'observation.depth'],
      ['tên camera lạ', { 'observation.images.a b': video }, 'observation.images.a b'],
      [
        'camera không phải video',
        { 'observation.images.head': { ...video, dtype: 'image' } },
        'observation.images.head',
      ],
      [
        'camera 4 kênh',
        { 'observation.images.head': { ...video, shape: [48, 64, 4] } },
        'observation.images.head',
      ],
      [
        'camera names sai',
        { 'observation.images.head': { ...video, names: ['h', 'w', 'c'] } },
        'observation.images.head',
      ],
    ];
    for (const [why, o, field] of cases) {
      expect(() => checkM1Meta({ ...META, ...o }), why).toThrow(
        expect.objectContaining({ name: 'M1DatasetError', field }),
      );
    }
    for (const [why, patch, field] of feat) {
      const features: Record<string, FeatureDef> = {};
      for (const [k, v] of Object.entries({ ...META.features, ...patch })) if (v) features[k] = v;
      expect(() => checkM1Meta({ ...META, features }), why).toThrow(
        expect.objectContaining({ name: 'M1DatasetError', field }),
      );
    }
  });
});

describe('TM.13 dataset M1: ghi và đọc lại', () => {
  it('3 episode, 3 camera: info.json, bố cục, giá trị đọc lại trùng từng bit, stats đủ khoá', async () => {
    const store = new datasetV3.MemoryStore();
    const { frames } = await writeSample(store);
    const info = JSON.parse(
      new TextDecoder().decode((await store.read('meta/info.json')) ?? undefined),
    ) as Record<string, unknown> & { features: Record<string, Record<string, unknown>> };
    expect(info['robot_type']).toBe('faibot_m1');
    expect(info['total_episodes']).toBe(3);
    expect(info['total_frames']).toBe(106);
    expect(info['features']['action']).toStrictEqual(META.features['action']);
    expect(Object.keys(info['features'])).toStrictEqual([
      ...Object.keys(META.features),
      'timestamp',
      'frame_index',
      'episode_index',
      'index',
      'task_index',
    ]);
    expect(await store.list('videos/observation.images.right_wrist/')).toStrictEqual([
      'videos/observation.images.right_wrist/chunk-000/file-000.mp4',
      'videos/observation.images.right_wrist/chunk-000/file-001.mp4',
      'videos/observation.images.right_wrist/chunk-000/file-002.mp4',
    ]);

    const ds = await datasetV3.readM1Dataset(store, decodeParquet);
    expect(ds.fps).toBe(30);
    expect(ds.cameras).toStrictEqual(CAMERAS.map((c) => ({ ...c })));
    expect(ds.totalEpisodes).toBe(3);
    expect(ds.totalFrames).toBe(106);
    expect(ds.episodes.map((e) => [e.length, e.task])).toStrictEqual(EPISODES);
    expect(ds.episodes[2]?.videos['observation.images.head']).toBe(
      'videos/observation.images.head/chunk-000/file-002.mp4',
    );
    let k = 0;
    for (const ep of ds.episodes) {
      for (let i = 0; i < ep.length; i++, k++) {
        const [a, s] = frames[k] as number[][];
        expect(bits(ep.action.subarray(i * 15, i * 15 + 15))).toStrictEqual(
          bits(Float32Array.from(a as number[])),
        );
        expect(bits(ep.state.subarray(i * 15, i * 15 + 15))).toStrictEqual(
          bits(Float32Array.from(s as number[])),
        );
      }
    }
    expect(k).toBe(frames.length);
    const stats = ds.stats;
    expect(Object.keys(stats ?? {})).toStrictEqual(Object.keys(info['features']));
    expect(stats?.['action']?.['mean']?.shape).toStrictEqual([15]);
    expect(stats?.['observation.images.head']?.['mean']?.shape).toStrictEqual([3, 1, 1]);
    expect(stats?.['index']?.['count']?.data).toStrictEqual([106]);
  });

  it('stats action/state của writer trùng computeEpisodeStats + aggregateStats tính thẳng (từng bit)', async () => {
    const store = new datasetV3.MemoryStore();
    const { frames } = await writeSample(store);
    const ds = await datasetV3.readM1Dataset(store, decodeParquet);
    let from = 0;
    const per: datasetV3.DatasetStats[] = [];
    for (const [n] of EPISODES) {
      const col = (j: 0 | 1): datasetV3.EpisodeColumn => {
        const data = new Float32Array(n * 15);
        for (let i = 0; i < n; i++)
          data.set((frames[from + i] as number[][])[j] as number[], i * 15);
        return { kind: 'vector', dtype: 'float32', rows: n, dim: 15, data };
      };
      per.push(datasetV3.computeEpisodeStats({ action: col(0), 'observation.state': col(1) }));
      from += n;
    }
    const want = datasetV3.parseStatsJson(
      datasetV3.statsJson(datasetV3.foldStats(per) as datasetV3.DatasetStats),
    );
    for (const key of ['action', 'observation.state']) {
      for (const [stat, v] of Object.entries(want[key] ?? {})) {
        expect(ds.stats?.[key]?.[stat], `${key}.${stat}`).toStrictEqual(v);
      }
    }
  });

  it('ghi tiếp dataset M1 (resume) rồi đọc lại đủ 5 episode; lệch camera thì từ chối ghi tiếp', async () => {
    const store = new datasetV3.MemoryStore();
    const first = await writeSample(store);
    const w = datasetV3.createV3Writer({ store, encodeParquet, decodeParquet, video: fakeVideo });
    const opened = await w.open(META, { resume: true });
    expect(opened.recovery).toMatchObject({ state: 'clean' });
    const more = await writeEpisodes(
      w,
      [
        [7, 'Thả khối'],
        [3, 'Gắp khối đỏ bằng hai tay'],
      ],
      3,
      77,
    );
    await w.finalize();
    const ds = await datasetV3.readM1Dataset(store, decodeParquet);
    expect(ds.totalEpisodes).toBe(5);
    expect(ds.episodes.map((e) => e.length)).toStrictEqual([40, 1, 65, 7, 3]);
    const last = more.frames.at(-1) as number[][];
    expect(Array.from(ds.episodes[4]?.state.subarray(30, 45) ?? [])).toStrictEqual(last[1]);
    expect(first.frames.length + more.frames.length).toBe(ds.totalFrames);
    expect(ds.stats?.['index']?.['count']?.data).toStrictEqual([116]);

    const fewer = m1DatasetMeta({ repoId: META.repoId, fps: 30, cameras: CAMERAS.slice(0, 1) });
    await expect(
      datasetV3
        .createV3Writer({ store, encodeParquet, decodeParquet, video: fakeVideo })
        .open(fewer, { resume: true }),
    ).rejects.toMatchObject({ code: 'dataset.meta_invalid' });
  });

  it('readM1Dataset từ chối dataset SO-101 và dataset M1 hỏng', async () => {
    const so = new datasetV3.MemoryStore();
    const motors = ['shoulder_pan', 'gripper'].map((m) => `${m}.pos`);
    const w = datasetV3.createV3Writer({ store: so, encodeParquet });
    await w.begin({
      repoId: 'x/so',
      robotType: 'so_follower',
      fps: 30,
      features: {
        action: { dtype: 'float32', shape: [2], names: motors },
        'observation.state': { dtype: 'float32', shape: [2], names: motors },
      },
    });
    w.addFrame({
      values: { action: new Float32Array(2), 'observation.state': new Float32Array(2) },
      t: 0,
    });
    await w.endEpisode('x');
    await w.finalize();
    await expect(datasetV3.readM1Dataset(so, decodeParquet)).rejects.toMatchObject({
      name: 'M1DatasetError',
      field: 'robot_type',
    });
    await expect(
      datasetV3.readM1Dataset(new datasetV3.MemoryStore(), decodeParquet),
    ).rejects.toMatchObject({ code: 'dataset.io' });

    // Mất một file data: thiếu khung.
    const m1 = new datasetV3.MemoryStore();
    await writeSample(m1);
    await m1.remove('data/chunk-000/file-001.parquet');
    await expect(datasetV3.readM1Dataset(m1, decodeParquet)).rejects.toMatchObject({
      code: 'dataset.io',
    });
    // info.json ghi sai tổng khung.
    const m2 = new datasetV3.MemoryStore();
    await writeSample(m2);
    const raw = JSON.parse(
      new TextDecoder().decode((await m2.read('meta/info.json')) ?? undefined),
    ) as Record<string, unknown>;
    await m2.write(
      'meta/info.json',
      new TextEncoder().encode(JSON.stringify({ ...raw, total_frames: 107 })),
    );
    await expect(datasetV3.readM1Dataset(m2, decodeParquet)).rejects.toMatchObject({
      code: 'dataset.io',
    });
  });

  it('readM1Dataset: info.json là mốc chốt; khung trùng, khung thiếu, episode thiếu meta đều báo dataset.io', async () => {
    /** Dataset mẫu đã sửa: `drop` xoá file, `copy` chép file, `info` vá info.json. */
    const tampered = async (o: {
      drop?: string;
      copy?: [string, string];
      info: Record<string, number>;
    }): Promise<datasetV3.MemoryStore> => {
      const st = new datasetV3.MemoryStore();
      await writeSample(st);
      if (o.drop !== undefined) await st.remove(o.drop);
      if (o.copy !== undefined) await st.write(o.copy[1], (await st.read(o.copy[0])) as Uint8Array);
      const raw = JSON.parse(
        new TextDecoder().decode((await st.read('meta/info.json')) ?? undefined),
      ) as Record<string, unknown>;
      await st.write(
        'meta/info.json',
        new TextEncoder().encode(JSON.stringify({ ...raw, ...o.info })),
      );
      return st;
    };
    // Episode 2 có file nhưng info.json chỉ chốt 2 episode (crash giữa lúc lưu): bỏ qua episode 2.
    const two = await datasetV3.readM1Dataset(
      await tampered({ info: { total_episodes: 2, total_frames: 41 } }),
      decodeParquet,
    );
    expect(two.episodes.map((e) => e.length)).toStrictEqual([40, 1]);
    // Trùng file data của episode 0, tổng khung vá cho khớp: vẫn phải phát hiện frame_index trùng.
    const dup = await tampered({
      copy: ['data/chunk-000/file-000.parquet', 'data/chunk-000/file-009.parquet'],
      info: { total_frames: 146 },
    });
    // Mất khung của episode 1, tổng khung vá cho khớp: episode thiếu khung.
    const hole = await tampered({
      drop: 'data/chunk-000/file-001.parquet',
      info: { total_frames: 105 },
    });
    // Mất meta/episodes của episode 1.
    const noMeta = await tampered({
      drop: 'meta/episodes/chunk-000/file-001.parquet',
      info: { total_frames: 105 },
    });
    for (const st of [dup, hole, noMeta]) {
      await expect(datasetV3.readM1Dataset(st, decodeParquet)).rejects.toMatchObject({
        code: 'dataset.io',
      });
    }
  });

  it('readM1Dataset: length hỏng, episode_index trùng trong meta/episodes, action/state null → dataset.io', async () => {
    const store = new datasetV3.MemoryStore();
    await writeSample(store);
    type Col = { at(i: number): unknown; length: number };
    type Patch = (name: string, col: Col | undefined, isMeta: boolean) => Col | undefined;
    /** decode có vá cột: `isMeta` khi bảng là meta/episodes (có cột `length`). */
    const patched =
      (patch: Patch): datasetV3.ParquetDecode =>
      (bytes) => {
        const t = decodeParquet(bytes);
        const isMeta = (t.getChild('length') ?? undefined) !== undefined;
        return new Proxy(t, {
          get(o, k) {
            if (k === 'getChild')
              return (n: string) =>
                patch(n, (o.getChild(n) ?? undefined) as Col | undefined, isMeta);
            const v = Reflect.get(o, k) as unknown;
            return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(o) : v;
          },
        });
      };
    const override =
      (name: string, meta: boolean, value: (i: number, old: unknown) => unknown): Patch =>
      (n, col, isMeta) =>
        n === name && isMeta === meta && col !== undefined
          ? { length: col.length, at: (i) => value(i, col.at(i)) }
          : col;
    // Bộ vá trong suốt: đọc được như thường.
    expect(
      (
        await datasetV3.readM1Dataset(
          store,
          patched((_n, c) => c),
        )
      ).totalFrames,
    ).toBe(106);
    const bad: [string, Patch][] = [
      ['length âm', override('length', true, () => -1n)],
      ['length lẻ', override('length', true, () => 1.5)],
      ['length khổng lồ', override('length', true, () => 2n ** 40n)],
      ['length > total_frames', override('length', true, () => 107n)],
      ['episode_index trùng', override('episode_index', true, () => 0n)],
      ['action null', override('action', false, (i, v) => (i === 3 ? null : v))],
      ['state null', override('observation.state', false, (i, v) => (i === 0 ? null : v))],
    ];
    // Hai file meta/episodes cùng ghi episode 0 (còn lại khớp hết): vẫn phải báo trùng.
    const dupMeta = new datasetV3.MemoryStore();
    await writeSample(dupMeta);
    await dupMeta.write(
      'meta/episodes/chunk-000/file-009.parquet',
      (await dupMeta.read('meta/episodes/chunk-000/file-000.parquet')) as Uint8Array,
    );
    await expect(datasetV3.readM1Dataset(dupMeta, decodeParquet)).rejects.toMatchObject({
      code: 'dataset.io',
    });
    for (const [why, patch] of bad) {
      await expect(datasetV3.readM1Dataset(store, patched(patch)), why).rejects.toMatchObject({
        code: 'dataset.io',
      });
    }
  });

  // Không có COMPAT_CASES_DIR và không có ffmpeg: báo bỏ qua. Có COMPAT_CASES_DIR mà thiếu ffmpeg thì vẫn chạy và
  // đỏ ở ffmpeg: pytest không được chạy trên ca thiếu video.
  it.skipIf(!EMIT && !hasFfmpeg())(
    'ghi bộ ca cho pytest (COMPAT_CASES_DIR): mp4 H.264 thật qua ffmpeg',
    async () => {
      const dir = process.env['COMPAT_CASES_DIR'] ?? '';
      const emit = EMIT;
      const root = emit ? join(dir, 'm1-dataset') : join(tmpdir(), `faibotic-m1-${process.pid}`);
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root, { recursive: true });
      const { frames, seeds } = await writeSample(new FsStore(join(root, 'dataset')), ffmpegVideo);
      const ds = await datasetV3.readM1Dataset(new FsStore(join(root, 'dataset')), decodeParquet);
      expect(ds.totalFrames).toBe(frames.length);
      writeFileSync(
        join(root, 'source.json'),
        JSON.stringify({
          meta: META,
          episodes: EPISODES,
          frames,
          cameras: CAMERAS.map((c) => `observation.images.${c.name}`),
          seeds,
          units: v0_6_1.M1_JOINT_UNITS,
        }),
      );
      if (!emit) rmSync(root, { recursive: true, force: true });
    },
    60_000,
  );
});

describe('đường xuất M1', () => {
  it('meta M1 ở `.` (v0_6_1, không kéo parquet); readM1Dataset ở dataset-v3', () => {
    const text = readFileSync(new URL('../src/v0_6_1/m1.ts', import.meta.url), 'utf8');
    expect(text).not.toMatch(/from '(@uwdata\/flechette|parquet-wasm|mediabunny)|dataset-v3\//);
    expect(typeof v0_6_1.m1DatasetMeta).toBe('function');
    expect(typeof v0_6_1.checkM1Info).toBe('function');
    expect(typeof datasetV3.readM1Dataset).toBe('function');
  });
});

describe('checkM1Info trên info.json thô', () => {
  it('robot_type null (dataset không ghi loại robot) bị từ chối', () => {
    expect(() => checkM1Info({ robot_type: null, fps: 30, features: META.features })).toThrow(
      M1DatasetError,
    );
  });
});
