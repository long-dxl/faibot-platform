// SPDX-License-Identifier: Apache-2.0
// ML.11: dataset LeRobot v3.0 của Faibot M1 bản gọn (`faibot_m1_lite`, 16 chiều, 3 camera 640×480). Quy ước meta
// (`v0_6_1.m1LiteDatasetMeta`, `checkM1LiteInfo`), ghi bằng writer v3 rồi đọc lại (`readM1LiteDataset`), stats, và
// bộ ca cho LeRobot Python (`tools/compat/tests/test_dataset_v3_m1_lite.py`, qua COMPAT_CASES_DIR): meta core để so
// với `hw_to_dataset_features` chạy trên dict viết tay phía Python, và dataset mp4 H.264 thật bằng ffmpeg.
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
const { m1LiteDatasetMeta, checkM1LiteInfo, checkM1LiteMeta, M1LiteDatasetError } = v0_6_1;

/** 16 tên theo bảng quy ước (tay 5+1, không `wrist_yaw`), viết tay, không suy ra từ mã đang kiểm. */
const NAMES = [
  'arm_left_shoulder_pan.pos',
  'arm_left_shoulder_lift.pos',
  'arm_left_elbow_flex.pos',
  'arm_left_wrist_flex.pos',
  'arm_left_wrist_roll.pos',
  'arm_left_gripper.pos',
  'arm_right_shoulder_pan.pos',
  'arm_right_shoulder_lift.pos',
  'arm_right_elbow_flex.pos',
  'arm_right_wrist_flex.pos',
  'arm_right_wrist_roll.pos',
  'arm_right_gripper.pos',
  'x.vel',
  'y.vel',
  'theta.vel',
  'lift_axis.height_mm',
];
const CAMERA_KEYS = [
  'observation.images.forward',
  'observation.images.wrist_left',
  'observation.images.wrist_right',
];
const VIDEO: FeatureDef = {
  dtype: 'video',
  shape: [480, 640, 3],
  names: ['height', 'width', 'channels'],
};
const META = m1LiteDatasetMeta({ repoId: 'faibotic/compat-m1-lite' });
/** Episode ngắn (camera 640×480 thật): có episode 1 khung, task lặp lại. */
const EPISODES: readonly [number, string][] = [
  [12, 'Nâng lift rồi gắp khối bằng tay trái'],
  [1, 'Đưa khối sang tay phải'],
  [20, 'Nâng lift rồi gắp khối bằng tay trái'],
];
const DIM = 16;

class FakeFrame {
  constructor(
    readonly displayWidth: number,
    readonly displayHeight: number,
    readonly seed: number,
  ) {}
  close(): void {}
}

/** Bộ mã hoá giả cho test đơn vị (không cần ffmpeg): mp4 là chuỗi đánh dấu. */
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

/**
 * Một hàng 16 số theo đơn vị quy ước: khớp tay độ, kẹp 0–100 %, đế m/s và độ/s, lift mm. Episode 1 mô phỏng nguồn
 * policy (đế ghi 0, lift giữ nguyên độ cao).
 */
function row(rnd: () => number, policy: boolean): Float32Array {
  return Float32Array.from(NAMES, (n) => {
    if (n === 'lift_axis.height_mm') return policy ? 120 : 50 + rnd() * 300;
    if (n === 'x.vel' || n === 'y.vel') return policy ? 0 : (rnd() - 0.5) * 0.4;
    if (n === 'theta.vel') return policy ? 0 : (rnd() - 0.5) * 120;
    if (n.endsWith('_gripper.pos')) return rnd() * 100;
    return (rnd() - 0.5) * 300;
  });
}

interface Written {
  /** `[action, state]` từng khung, theo thứ tự ghi. */
  readonly frames: number[][][];
  /** `seeds[ep][cam][i]`. */
  readonly seeds: number[][][];
}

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
      const action = row(rnd, ep === 1);
      const state = row(rnd, ep === 1);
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
  const out = await writeEpisodes(w, EPISODES, 0, 1616);
  await w.finalize();
  return out;
}

const bits = (a: Float32Array): number[] => Array.from(new Uint32Array(a.slice().buffer));

type Info = Record<string, unknown> & {
  features: Record<string, Record<string, unknown> & { info?: Record<string, unknown> }>;
};
async function readInfoJson(store: DatasetStore): Promise<Info> {
  return JSON.parse(
    new TextDecoder().decode((await store.read('meta/info.json')) ?? undefined),
  ) as Info;
}

describe('ML.11 dataset M1 bản gọn: quy ước', () => {
  it('16 tên đúng thứ tự, không wrist_yaw, robot_type faibot_m1_lite, 30 fps, 3 camera 640×480, H.264', () => {
    expect(v0_6_1.M1_LITE_NAMES).toStrictEqual(NAMES);
    expect(v0_6_1.M1_LITE_NAMES.some((n) => n.includes('wrist_yaw'))).toBe(false);
    expect(v0_6_1.M1_LITE_ROBOT_TYPE).toBe('faibot_m1_lite');
    expect(META).toStrictEqual({
      repoId: 'faibotic/compat-m1-lite',
      robotType: 'faibot_m1_lite',
      fps: 30,
      video: { codec: 'h264' },
      features: {
        action: { dtype: 'float32', shape: [16], names: NAMES },
        'observation.state': { dtype: 'float32', shape: [16], names: NAMES },
        'observation.images.forward': VIDEO,
        'observation.images.wrist_left': VIDEO,
        'observation.images.wrist_right': VIDEO,
      },
    });
    expect(Object.keys(META.features)).toStrictEqual([
      'action',
      'observation.state',
      ...CAMERA_KEYS,
    ]);
    expect(m1LiteDatasetMeta({ repoId: 'x/y', fps: 15 }).fps).toBe(15);
    expect(checkM1LiteMeta(META)).toStrictEqual({
      mode: 'di_dong',
      names: NAMES,
      fps: 30,
      cameras: [
        { name: 'forward', width: 640, height: 480 },
        { name: 'wrist_left', width: 640, height: 480 },
        { name: 'wrist_right', width: 640, height: 480 },
      ],
    });
  });

  it('đơn vị và chuẩn hoá: tay độ DEGREES, kẹp RANGE_0_100, đế m/s và độ/s, lift mm', () => {
    const by = Object.fromEntries(v0_6_1.M1_LITE_CHANNELS.map((c) => [c.name, c]));
    expect(v0_6_1.M1_LITE_CHANNELS.map((c) => c.name)).toStrictEqual(NAMES);
    for (const side of ['left', 'right']) {
      for (const j of ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll']) {
        expect(by[`arm_${side}_${j}.pos`]).toStrictEqual({
          name: `arm_${side}_${j}.pos`,
          unit: 'deg',
          norm: 'degrees',
          command: 'position',
        });
      }
      expect(by[`arm_${side}_gripper.pos`]).toMatchObject({
        unit: 'percent_open',
        norm: 'range_0_100',
      });
    }
    expect(by['x.vel']).toMatchObject({ unit: 'm/s', norm: null, command: 'velocity' });
    expect(by['y.vel']).toMatchObject({ unit: 'm/s', norm: null, command: 'velocity' });
    expect(by['theta.vel']).toMatchObject({ unit: 'deg/s', norm: null, command: 'velocity' });
    expect(by['lift_axis.height_mm']).toMatchObject({ unit: 'mm', norm: null, command: 'height' });
    // Hằng đông cứng: không sửa được lúc chạy.
    expect(Object.isFrozen(v0_6_1.M1_LITE_NAMES)).toBe(true);
    expect(Object.isFrozen(v0_6_1.M1_LITE_CHANNELS[0])).toBe(true);
    expect(Object.isFrozen(v0_6_1.M1_LITE_CAMERAS[0])).toBe(true);
  });

  it('m1LiteDatasetMeta từ chối fps ngoài 30 và 15', () => {
    for (const fps of [0, 10, 29.97, 60, Number.NaN]) {
      expect(() => m1LiteDatasetMeta({ repoId: 'x/y', fps }), String(fps)).toThrow(
        expect.objectContaining({ name: 'M1LiteDatasetError', field: 'fps' }),
      );
    }
  });

  it('checkM1LiteMeta từ chối mọi lệch quy ước, báo đúng trường', () => {
    const swap = [...NAMES];
    [swap[0], swap[6]] = [swap[6] as string, swap[0] as string];
    const liftFirst = [NAMES[15] as string, ...NAMES.slice(0, 15)];
    const withYaw = [...NAMES.slice(0, 4), 'arm_left_wrist_yaw.pos', ...NAMES.slice(4)];
    const vec = (o: Partial<FeatureDef>): FeatureDef => ({
      dtype: 'float32',
      shape: [16],
      names: NAMES,
      ...o,
    });
    const meta: [string, Partial<DatasetMeta>, string][] = [
      ['robot_type M1 cũ', { robotType: 'faibot_m1' }, 'robot_type'],
      ['robot_type SO-101', { robotType: 'so_follower' }, 'robot_type'],
      ['fps 0', { fps: 0 }, 'fps'],
      ['fps lẻ', { fps: 29.97 }, 'fps'],
      ['fps 60', { fps: 60 }, 'fps'],
      ['codec AV1', { video: { codec: 'av1' } }, 'video.codec'],
    ];
    for (const [why, o, field] of meta) {
      expect(() => checkM1LiteMeta({ ...META, ...o }), why).toThrow(
        expect.objectContaining({ name: 'M1LiteDatasetError', field }),
      );
    }
    const feat: [string, Record<string, FeatureDef | undefined>, string][] = [
      ['đổi chỗ tay trái/phải', { action: vec({ names: swap }) }, 'action'],
      ['lift đứng đầu', { 'observation.state': vec({ names: liftFirst }) }, 'observation.state'],
      ['thêm wrist_yaw (18 chiều cũ)', { action: vec({ shape: [17], names: withYaw }) }, 'action'],
      [
        'tên thiếu hậu tố',
        { action: vec({ names: NAMES.map((n) => n.split('.')[0] ?? n) }) },
        'action',
      ],
      ['15 tên', { action: vec({ shape: [15], names: NAMES.slice(0, 15) }) }, 'action'],
      ['shape 18', { action: vec({ shape: [18] }) }, 'action'],
      ['shape 2 chiều', { action: vec({ shape: [16, 1] }) }, 'action'],
      ['names null', { action: vec({ names: null }) }, 'action'],
      ['float64', { 'observation.state': vec({ dtype: 'float64' }) }, 'observation.state'],
      ['state lệch action', { 'observation.state': vec({ names: swap }) }, 'observation.state'],
      ['thiếu state', { 'observation.state': undefined }, 'observation.state'],
      ['thiếu action', { action: undefined }, 'action'],
      ['thiếu camera', { 'observation.images.wrist_left': undefined }, CAMERA_KEYS[1] as string],
      ['cột lạ', { 'observation.effort': vec({}) }, 'observation.effort'],
      ['tên camera M1 cũ', { 'observation.images.head': VIDEO }, 'observation.images.head'],
      ['video ngoài observation.images', { 'observation.depth': VIDEO }, 'observation.depth'],
      [
        'camera không phải video',
        { 'observation.images.forward': { ...VIDEO, dtype: 'image' } },
        'observation.images.forward',
      ],
      [
        'camera 320×240',
        { 'observation.images.forward': { ...VIDEO, shape: [240, 320, 3] } },
        'observation.images.forward',
      ],
      [
        'camera đảo cao/rộng',
        { 'observation.images.wrist_right': { ...VIDEO, shape: [640, 480, 3] } },
        'observation.images.wrist_right',
      ],
      [
        'camera 4 kênh',
        { 'observation.images.forward': { ...VIDEO, shape: [480, 640, 4] } },
        'observation.images.forward',
      ],
      [
        'camera names sai',
        { 'observation.images.forward': { ...VIDEO, names: ['h', 'w', 'c'] } },
        'observation.images.forward',
      ],
    ];
    for (const [why, patch, field] of feat) {
      const features: Record<string, FeatureDef> = {};
      for (const [k, v] of Object.entries({ ...META.features, ...patch })) if (v) features[k] = v;
      expect(() => checkM1LiteMeta({ ...META, features }), why).toThrow(
        expect.objectContaining({ name: 'M1LiteDatasetError', field }),
      );
    }
    // Thứ tự khoá: camera theo cấu hình, vector trước camera.
    const f = META.features;
    const order = (keys: string[]): Record<string, FeatureDef> =>
      Object.fromEntries(keys.map((k) => [k, f[k] as FeatureDef]));
    const reorders: [string, string[]][] = [
      ['camera đảo thứ tự', ['action', 'observation.state', ...[...CAMERA_KEYS].reverse()]],
      ['state trước action', ['observation.state', 'action', ...CAMERA_KEYS]],
      ['camera trước vector', [...CAMERA_KEYS, 'action', 'observation.state']],
    ];
    for (const [why, keys] of reorders) {
      expect(() => checkM1LiteMeta({ ...META, features: order(keys) }), why).toThrow(
        expect.objectContaining({ name: 'M1LiteDatasetError', field: 'features' }),
      );
    }
  });

  it('checkM1LiteInfo trên info.json thô: robot_type null, codebase_version, cột mặc định, khối info camera', () => {
    const base = { robot_type: 'faibot_m1_lite', fps: 30, features: META.features };
    expect(() => checkM1LiteInfo({ ...base, robot_type: null })).toThrow(M1LiteDatasetError);
    expect(() => checkM1LiteInfo({ ...base, codebase_version: 'v2.1' })).toThrow(
      expect.objectContaining({ field: 'codebase_version' }),
    );
    expect(checkM1LiteInfo({ ...base, codebase_version: 'v3.0' }).fps).toBe(30);
    // Cột mặc định sai dtype hay shape.
    const withDefault = (k: string, d: FeatureDef) => ({
      ...base,
      features: { ...META.features, [k]: d },
    });
    expect(() =>
      checkM1LiteInfo(withDefault('frame_index', { dtype: 'float32', shape: [1], names: null })),
    ).toThrow(expect.objectContaining({ field: 'frame_index' }));
    expect(() =>
      checkM1LiteInfo(withDefault('timestamp', { dtype: 'float32', shape: [2], names: null })),
    ).toThrow(expect.objectContaining({ field: 'timestamp' }));
    // Khối info của camera lệch fps, cỡ ảnh, hay là ảnh độ sâu.
    const key = 'observation.images.wrist_left';
    const camInfo = {
      'video.height': 480,
      'video.width': 640,
      'video.fps': 30,
      'video.channels': 3,
      is_depth_map: false,
    };
    const withInfo = (info: Record<string, unknown>) => ({
      ...base,
      features: { ...META.features, [key]: { ...VIDEO, info } },
    });
    expect(checkM1LiteInfo(withInfo(camInfo)).cameras).toHaveLength(3);
    for (const [k, v] of [
      ['video.fps', 15],
      ['video.height', 240],
      ['video.width', 320],
      ['video.channels', 1],
      ['is_depth_map', true],
    ] as const) {
      expect(() => checkM1LiteInfo(withInfo({ ...camInfo, [k]: v })), k).toThrow(
        expect.objectContaining({ name: 'M1LiteDatasetError', field: key }),
      );
    }
    // Dataset 15 fps: khối info phải ghi 15.
    expect(() => checkM1LiteInfo({ ...withInfo(camInfo), fps: 15 })).toThrow(
      expect.objectContaining({ field: key }),
    );
    // Codec không kiểm ở info.json (dataset đã chuyển sang AV1 vẫn hợp lệ).
    expect(checkM1LiteInfo(withInfo({ ...camInfo, 'video.codec': 'av1' })).fps).toBe(30);
  });
});

describe('ML.11 dataset M1 bản gọn: ghi và đọc lại', () => {
  it('3 episode, 3 camera: info.json qua checkM1LiteInfo, giá trị đọc lại trùng từng bit', async () => {
    const store = new datasetV3.MemoryStore();
    const { frames } = await writeSample(store);
    const info = await readInfoJson(store);
    expect(info['robot_type']).toBe('faibot_m1_lite');
    expect(info['codebase_version']).toBe('v3.0');
    expect(info['total_frames']).toBe(33);
    expect(Object.keys(info.features)).toStrictEqual([
      ...Object.keys(META.features),
      'timestamp',
      'frame_index',
      'episode_index',
      'index',
      'task_index',
    ]);
    expect(info.features['observation.images.forward']?.info).toMatchObject({
      'video.height': 480,
      'video.width': 640,
      'video.codec': 'h264',
      'video.fps': 30,
      is_depth_map: false,
    });
    expect(
      checkM1LiteInfo(info as unknown as Parameters<typeof checkM1LiteInfo>[0]).cameras,
    ).toHaveLength(3);

    const ds = await datasetV3.readM1LiteDataset(store, decodeParquet);
    expect(ds.fps).toBe(30);
    expect(ds.cameras.map((c) => c.name)).toStrictEqual(['forward', 'wrist_left', 'wrist_right']);
    expect(ds.totalEpisodes).toBe(3);
    expect(ds.episodes.map((e) => [e.length, e.task])).toStrictEqual(EPISODES);
    expect(ds.episodes[2]?.videos['observation.images.wrist_right']).toBe(
      'videos/observation.images.wrist_right/chunk-000/file-002.mp4',
    );
    let k = 0;
    for (const ep of ds.episodes) {
      for (let i = 0; i < ep.length; i++, k++) {
        const [a, s] = frames[k] as number[][];
        expect(bits(ep.action.subarray(i * DIM, i * DIM + DIM))).toStrictEqual(
          bits(Float32Array.from(a as number[])),
        );
        expect(bits(ep.state.subarray(i * DIM, i * DIM + DIM))).toStrictEqual(
          bits(Float32Array.from(s as number[])),
        );
      }
    }
    expect(k).toBe(frames.length);
    // Episode nguồn policy: đế 0, lift giữ.
    const pol = ds.episodes[1]?.action ?? new Float32Array();
    expect(Array.from(pol.subarray(12, 16))).toStrictEqual([0, 0, 0, 120]);
    expect(ds.stats?.['action']?.['mean']?.shape).toStrictEqual([16]);
    expect(ds.stats?.['observation.images.forward']?.['mean']?.shape).toStrictEqual([3, 1, 1]);
  });

  it('stats action/state của writer trùng computeEpisodeStats + aggregateStats tính thẳng (từng bit)', async () => {
    const store = new datasetV3.MemoryStore();
    const { frames } = await writeSample(store);
    const ds = await datasetV3.readM1LiteDataset(store, decodeParquet);
    let from = 0;
    const per: datasetV3.DatasetStats[] = [];
    for (const [n] of EPISODES) {
      const col = (j: 0 | 1): datasetV3.EpisodeColumn => {
        const data = new Float32Array(n * DIM);
        for (let i = 0; i < n; i++)
          data.set((frames[from + i] as number[][])[j] as number[], i * DIM);
        return { kind: 'vector', dtype: 'float32', rows: n, dim: DIM, data };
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

  it('ghi tiếp (resume) rồi đọc lại; lệch fps thì từ chối ghi tiếp', async () => {
    const store = new datasetV3.MemoryStore();
    await writeSample(store);
    const w = datasetV3.createV3Writer({ store, encodeParquet, decodeParquet, video: fakeVideo });
    expect((await w.open(META, { resume: true })).recovery).toMatchObject({ state: 'clean' });
    const more = await writeEpisodes(w, [[4, 'Thả khối']], 3, 77);
    await w.finalize();
    const ds = await datasetV3.readM1LiteDataset(store, decodeParquet);
    expect(ds.episodes.map((e) => e.length)).toStrictEqual([12, 1, 20, 4]);
    const last = more.frames.at(-1) as number[][];
    expect(
      bits(ds.episodes[3]?.state.subarray(3 * DIM, 4 * DIM) ?? new Float32Array()),
    ).toStrictEqual(bits(Float32Array.from(last[1] as number[])));
    const slow = m1LiteDatasetMeta({ repoId: META.repoId, fps: 15 });
    await expect(
      datasetV3
        .createV3Writer({ store, encodeParquet, decodeParquet, video: fakeVideo })
        .open(slow, { resume: true }),
    ).rejects.toMatchObject({ code: 'dataset.meta_invalid' });
  });

  it('readM1LiteDataset từ chối dataset Faibot M1 (faibot_m1, 15 chiều), kho rỗng và dataset hỏng', async () => {
    const m1 = new datasetV3.MemoryStore();
    const old = v0_6_1.m1DatasetMeta({ repoId: 'x/m1', fps: 30, cameras: [] });
    const w = datasetV3.createV3Writer({ store: m1, encodeParquet });
    await w.begin(old);
    w.addFrame({
      values: { action: new Float32Array(15), 'observation.state': new Float32Array(15) },
      t: 0,
    });
    await w.endEpisode('x');
    await w.finalize();
    await expect(datasetV3.readM1LiteDataset(m1, decodeParquet)).rejects.toMatchObject({
      name: 'M1LiteDatasetError',
      field: 'robot_type',
    });
    await expect(
      datasetV3.readM1LiteDataset(new datasetV3.MemoryStore(), decodeParquet),
    ).rejects.toMatchObject({ code: 'dataset.io' });
    const broken = new datasetV3.MemoryStore();
    await writeSample(broken);
    await broken.remove('data/chunk-000/file-001.parquet');
    await expect(datasetV3.readM1LiteDataset(broken, decodeParquet)).rejects.toMatchObject({
      code: 'dataset.io',
    });
  });

  // Meta cho pytest so với `hw_to_dataset_features` (không cần ffmpeg).
  it.skipIf(!EMIT)('ghi meta core cho pytest (COMPAT_CASES_DIR/m1-lite-meta.json)', () => {
    const dir = process.env['COMPAT_CASES_DIR'] ?? '';
    writeFileSync(
      join(dir, 'm1-lite-meta.json'),
      JSON.stringify({
        meta: META,
        meta15: m1LiteDatasetMeta({ repoId: META.repoId, fps: 15 }),
        metaTramBan: m1LiteDatasetMeta({
          repoId: 'faibotic/compat-m1-lite-tram-ban',
          mode: 'tram_ban',
        }),
        channels: v0_6_1.M1_LITE_CHANNELS,
      }),
    );
  });

  // Không có COMPAT_CASES_DIR và không có ffmpeg: báo bỏ qua. Có COMPAT_CASES_DIR mà thiếu ffmpeg thì vẫn chạy và
  // đỏ ở ffmpeg: pytest không được chạy trên ca thiếu video.
  it.skipIf(!EMIT && !hasFfmpeg())(
    'ghi bộ ca dataset cho pytest (COMPAT_CASES_DIR): mp4 H.264 640×480 thật qua ffmpeg',
    async () => {
      const dir = process.env['COMPAT_CASES_DIR'] ?? '';
      const root = EMIT
        ? join(dir, 'm1-lite-dataset')
        : join(tmpdir(), `faibotic-m1-lite-${process.pid}`);
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root, { recursive: true });
      const { frames, seeds } = await writeSample(new FsStore(join(root, 'dataset')), ffmpegVideo);
      const ds = await datasetV3.readM1LiteDataset(
        new FsStore(join(root, 'dataset')),
        decodeParquet,
      );
      expect(ds.totalFrames).toBe(frames.length);
      // Chỉ khung, task, hạt giống ảnh: phía Python tự dựng features bằng LeRobot, không đọc meta này.
      writeFileSync(
        join(root, 'source.json'),
        JSON.stringify({ repoId: META.repoId, episodes: EPISODES, frames, seeds }),
      );
      if (!EMIT) rmSync(root, { recursive: true, force: true });
    },
    120_000,
  );
});

describe('đường xuất M1 bản gọn', () => {
  it('meta ở `.` (v0_6_1, không kéo parquet); readM1LiteDataset ở dataset-v3', () => {
    const text = readFileSync(new URL('../src/v0_6_1/m1-lite.ts', import.meta.url), 'utf8');
    expect(text).not.toMatch(/from '(@uwdata\/flechette|parquet-wasm|mediabunny)|dataset-v3\//);
    expect(typeof v0_6_1.m1LiteDatasetMeta).toBe('function');
    expect(typeof v0_6_1.checkM1LiteInfo).toBe('function');
    expect(typeof datasetV3.readM1LiteDataset).toBe('function');
  });
});

describe('ML.11 trạm bàn: dataset faibot_m1_lite_tram_ban 12 chiều', () => {
  /** 12 tên tay viết tay theo mục 1.2 (12 khoá đầu của bảng 16), không suy ra từ mã đang kiểm. */
  const TB_NAMES = NAMES.slice(0, 12);
  const TB = m1LiteDatasetMeta({ repoId: 'faibotic/compat-m1-lite-tram-ban', mode: 'tram_ban' });

  it('tram_ban.meta: robot_type faibot_m1_lite_tram_ban, action/state [12] đúng 12 khoá tay, 3 camera như di động', () => {
    expect(v0_6_1.M1_LITE_TRAM_BAN_ROBOT_TYPE).toBe('faibot_m1_lite_tram_ban');
    expect(v0_6_1.M1_LITE_TRAM_BAN_NAMES).toStrictEqual(TB_NAMES);
    expect(TB).toStrictEqual({
      repoId: 'faibotic/compat-m1-lite-tram-ban',
      robotType: 'faibot_m1_lite_tram_ban',
      fps: 30,
      video: { codec: 'h264' },
      features: {
        action: { dtype: 'float32', shape: [12], names: TB_NAMES },
        'observation.state': { dtype: 'float32', shape: [12], names: TB_NAMES },
        'observation.images.forward': VIDEO,
        'observation.images.wrist_left': VIDEO,
        'observation.images.wrist_right': VIDEO,
      },
    });
    expect(checkM1LiteMeta(TB)).toMatchObject({ mode: 'tram_ban', names: TB_NAMES, fps: 30 });
    expect(
      checkM1LiteInfo({ robot_type: TB.robotType, fps: 30, features: TB.features }, 'tram_ban')
        .mode,
    ).toBe('tram_ban');
  });

  it('tram_ban.mismatch: robot_type và số chiều không trộn được hai chiều; chế độ chỉ định lệch bị từ chối', () => {
    // robot_type trạm bàn mà 16 chiều, và robot_type di động mà 12 chiều
    expect(() => checkM1LiteMeta({ ...META, robotType: 'faibot_m1_lite_tram_ban' })).toThrow(
      M1LiteDatasetError,
    );
    expect(() => checkM1LiteMeta({ ...TB, robotType: 'faibot_m1_lite' })).toThrow(
      M1LiteDatasetError,
    );
    expect(() =>
      checkM1LiteInfo({ robot_type: TB.robotType, fps: 30, features: TB.features }, 'di_dong'),
    ).toThrow(/robot_type/);
    expect(() =>
      checkM1LiteInfo({ robot_type: META.robotType, fps: 30, features: META.features }, 'tram_ban'),
    ).toThrow(/robot_type/);
    expect(() => m1LiteDatasetMeta({ repoId: 'x/y', mode: 'abc' as 'tram_ban' })).toThrow(
      M1LiteDatasetError,
    );
  });

  it('tram_ban.roundtrip: ghi 2 episode 12 chiều + 3 camera rồi đọc lại trùng từng bit; đọc với mode sai bị từ chối', async () => {
    const store = new datasetV3.MemoryStore();
    const w = datasetV3.createV3Writer({ store, encodeParquet, video: fakeVideo });
    await w.begin(TB);
    const rnd = lcg(77);
    const frames: Float32Array[][] = [];
    const eps: [number, string][] = [
      [5, 'Gắp khối trên bàn bằng tay trái'],
      [3, 'Đưa khối sang tay phải'],
    ];
    for (const [n, task] of eps) {
      for (let i = 0; i < n; i++) {
        const action = row(rnd, false).slice(0, 12);
        const state = row(rnd, false).slice(0, 12);
        frames.push([action, state]);
        const images = Object.fromEntries(
          CAMERA_KEYS.map((key, c) => [
            key,
            {
              frame: new FakeFrame(640, 480, c + i) as unknown as VideoFrame,
              camera: key.slice(19),
              tick: i,
              tCaptureMs: i * 33,
            },
          ]),
        );
        w.addFrame({ values: { action, 'observation.state': state }, images, t: i * 33 });
      }
      await w.endEpisode(task);
    }
    await w.finalize();
    const info = await readInfoJson(store);
    expect(info['robot_type']).toBe('faibot_m1_lite_tram_ban');
    expect(info.features['action']).toMatchObject({ shape: [12], names: TB_NAMES });
    const ds = await datasetV3.readM1LiteDataset(store, decodeParquet);
    expect(ds.mode).toBe('tram_ban');
    expect(ds.names).toStrictEqual(TB_NAMES);
    expect(ds.episodes.map((e) => [e.length, e.task])).toStrictEqual(eps);
    const got = ds.episodes.flatMap((e) =>
      Array.from({ length: e.length }, (_, f) => [
        e.action.slice(f * 12, f * 12 + 12),
        e.state.slice(f * 12, f * 12 + 12),
      ]),
    );
    expect(got.map(([a, st]) => [bits(a!), bits(st!)])).toStrictEqual(
      frames.map(([a, st]) => [bits(a!), bits(st!)]),
    );
    expect((await datasetV3.readM1LiteDataset(store, decodeParquet, 'tram_ban')).totalFrames).toBe(
      8,
    );
    await expect(
      datasetV3.readM1LiteDataset(store, decodeParquet, 'di_dong'),
    ).rejects.toBeInstanceOf(M1LiteDatasetError);
  });
});
