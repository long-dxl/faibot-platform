// SPDX-License-Identifier: Apache-2.0
// WP-302: writer v3 lõi. Test đơn vị ở đây; đối chiếu với LeRobotDataset 0.6.1 ở tools/compat
// (tests/test_dataset_v3.py) qua thư mục COMPAT_CASES_DIR.
/// <reference types="node" />
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as parquetWasm from 'parquet-wasm';
import { tableFromIPC } from '@uwdata/flechette';
import { describe, expect, it } from 'vitest';
import * as datasetV3 from '../src/dataset-v3/index.ts';
import type { DatasetMeta } from '@faibotic/contracts';
import { lcg } from './cases.ts';
import { FsStore } from './fs-store.ts';

const encodeParquet = datasetV3.parquetEncoder(parquetWasm);
const MOTORS = [
  'shoulder_pan',
  'shoulder_lift',
  'elbow_flex',
  'wrist_flex',
  'wrist_roll',
  'gripper',
].map((m) => `${m}.pos`);
const META: DatasetMeta = {
  repoId: 'faibotic/compat-v3-core',
  robotType: 'so_follower',
  fps: 30,
  features: {
    action: { dtype: 'float32', shape: [6], names: MOTORS },
    'observation.state': { dtype: 'float32', shape: [6], names: MOTORS },
  },
};
/** Episode: số khung và task; task lặp lại để kiểm task_index. */
const EPISODES: readonly [number, string][] = [
  [45, 'Pick the red cube'],
  [1, 'Đặt khối vào hộp'],
  [90, 'Pick the red cube'],
  [30, 'Đặt khối vào hộp'],
];

function readTable(bytes: Uint8Array): ReturnType<typeof tableFromIPC> {
  return tableFromIPC(parquetWasm.readParquet(bytes).intoIPCStream(), { useBigInt: true });
}

/** Ghi bộ ca chuẩn; trả các khung đã ghi để so ở Python. */
async function writeSample(store: datasetV3.MemoryStore | FsStore): Promise<number[][][]> {
  const w = datasetV3.createV3Writer({ store, encodeParquet });
  await w.begin(META);
  const rnd = lcg(302);
  const frames: number[][][] = [];
  // Một episode bị bỏ giữa chừng trước khi ghi thật: không được để lại dấu vết.
  w.addFrame({
    values: { action: new Float32Array(6), 'observation.state': new Float32Array(6) },
    t: 0,
  });
  w.discardEpisode();
  for (const [n, task] of EPISODES) {
    for (let i = 0; i < n; i++) {
      const action = Float32Array.from({ length: 6 }, () => (rnd() - 0.5) * 360);
      const state = Float32Array.from({ length: 6 }, () => (rnd() - 0.5) * 360);
      frames.push([Array.from(action), Array.from(state)]);
      w.addFrame({ values: { action, 'observation.state': state }, t: i * 33.3 });
    }
    await w.endEpisode(task);
  }
  const handle = await w.finalize();
  expect(handle.totalEpisodes).toBe(EPISODES.length);
  return frames;
}

describe('dataset v3: writer lõi (không video)', () => {
  it('ghi đúng bố cục: data, meta/episodes, tasks, info', async () => {
    const store = new datasetV3.MemoryStore();
    await writeSample(store);
    expect(await store.list('')).toStrictEqual([
      'data/chunk-000/file-000.parquet',
      'data/chunk-000/file-001.parquet',
      'data/chunk-000/file-002.parquet',
      'data/chunk-000/file-003.parquet',
      'meta/episodes/chunk-000/file-000.parquet',
      'meta/episodes/chunk-000/file-001.parquet',
      'meta/episodes/chunk-000/file-002.parquet',
      'meta/episodes/chunk-000/file-003.parquet',
      'meta/info.json',
      'meta/stats.json',
      'meta/tasks.parquet',
    ]);
    const info = JSON.parse(
      new TextDecoder().decode((await store.read('meta/info.json')) ?? undefined),
    ) as Record<string, unknown>;
    expect(info['total_frames']).toBe(166);
    expect(info['total_tasks']).toBe(2);
    expect(info['splits']).toStrictEqual({ train: '0:4' });
    const data = readTable(
      (await store.read('data/chunk-000/file-002.parquet')) ?? new Uint8Array(),
    );
    expect(data.numRows).toBe(90);
    expect(data.names).toStrictEqual([
      'action',
      'observation.state',
      'timestamp',
      'frame_index',
      'episode_index',
      'index',
      'task_index',
    ]);
    expect(data.getChild('index')?.at(0)).toBe(46n);
    expect(data.getChild('task_index')?.at(0)).toBe(0n);
    expect(data.getChild('timestamp')?.at(89)).toBe(Math.fround(89 / 30));
  });

  it('từ chối sai thứ tự và khung sai', async () => {
    const w = datasetV3.createV3Writer({ store: new datasetV3.MemoryStore(), encodeParquet });
    expect(() => w.addFrame({ values: {}, t: 0 })).toThrow(datasetV3.DatasetError);
    await w.begin(META);
    const bad = [
      { action: new Float32Array(6) },
      { action: new Float32Array(5), 'observation.state': new Float32Array(6) },
      {
        action: Float32Array.of(0, 0, 0, 0, 0, Number.NaN),
        'observation.state': new Float32Array(6),
      },
      {
        action: new Float32Array(6),
        'observation.state': new Float32Array(6),
        extra: new Float32Array(1),
      },
    ];
    for (const values of bad) {
      expect(() => w.addFrame({ values, t: 0 })).toThrow(
        expect.objectContaining({ code: 'dataset.frame_invalid' }),
      );
    }
    await expect(w.endEpisode('x')).rejects.toMatchObject({ code: 'dataset.state' });
    await expect(
      datasetV3
        .createV3Writer({ store: new datasetV3.MemoryStore(), encodeParquet })
        .begin({ ...META, fps: 0 }),
    ).rejects.toMatchObject({ code: 'dataset.meta_invalid' });
    await expect(
      datasetV3.createV3Writer({ store: new datasetV3.MemoryStore(), encodeParquet }).begin({
        ...META,
        features: {
          'observation.images.top': {
            dtype: 'video',
            shape: [480, 640, 3],
            names: ['height', 'width', 'channels'],
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'dataset.meta_invalid' });
  });

  it('C9 v0.1: status đếm khung; resume vào kho trống là ghi mới', async () => {
    const w = datasetV3.createV3Writer({ store: new datasetV3.MemoryStore(), encodeParquet });
    expect((await w.open(META, { resume: true })).recovery).toMatchObject({ state: 'empty' });
    const values = { action: new Float32Array(6), 'observation.state': new Float32Array(6) };
    w.addFrame({ values, t: 0 });
    w.addFrame({ values, t: 33 });
    expect(w.status()).toMatchObject({ open: true, episodeFrames: 2, episodes: 0, error: null });
    w.discardEpisode();
    w.addFrame({ values, t: 66 });
    await w.endEpisode('x');
    expect(w.status()).toMatchObject({
      open: false,
      episodeFrames: 0,
      episodes: 1,
      totalFrames: 1,
      droppedFrames: 2,
    });
  });

  it('báo hết hạn mức bằng mã dataset.quota', async () => {
    const full = (): Promise<void> =>
      Promise.reject(new DOMException('full', 'QuotaExceededError'));
    // Đầy ngay lúc mở: không ghi được file đánh dấu thì không mở (khôi phục cần đánh dấu có trước mọi file).
    const store0 = new datasetV3.MemoryStore();
    store0.write = full;
    await expect(
      datasetV3.createV3Writer({ store: store0, encodeParquet }).begin(META),
    ).rejects.toMatchObject({ code: 'dataset.quota' });
    // Đầy sau khi mở.
    const store = new datasetV3.MemoryStore();
    const w = datasetV3.createV3Writer({ store, encodeParquet });
    await w.begin(META);
    store.write = full;
    w.addFrame({
      values: { action: new Float32Array(6), 'observation.state': new Float32Array(6) },
      t: 0,
    });
    await expect(w.endEpisode('x')).rejects.toMatchObject({ code: 'dataset.quota' });
  });

  it('chunk/file theo update_chunk_file_indices (1000 file mỗi chunk)', () => {
    expect(datasetV3.chunkFile(999)).toStrictEqual({ chunk: 0, file: 999 });
    expect(datasetV3.chunkFile(1000)).toStrictEqual({ chunk: 1, file: 0 });
    expect(datasetV3.dataPath(1, 2)).toBe('data/chunk-001/file-002.parquet');
    expect(datasetV3.videoPath('observation.images.top', 0, 7)).toBe(
      'videos/observation.images.top/chunk-000/file-007.mp4',
    );
  });

  it('pyJsonDumps giống json.dumps của Python', () => {
    expect(datasetV3.pyJsonDumps({ a: [1, null, true], b: 'Đặt' })).toBe(
      '{"a": [1, null, true], "b": "\\u0110\\u1eb7t"}',
    );
    expect(
      datasetV3.hfFeatures({ x: { dtype: 'float32', shape: [1], names: null } })['x'],
    ).toStrictEqual({
      dtype: 'float32',
      _type: 'Value',
    });
  });

  it('ghi bộ ca cho pytest (COMPAT_CASES_DIR)', async () => {
    const dir = process.env['COMPAT_CASES_DIR'];
    const root =
      dir !== undefined && dir !== ''
        ? join(dir, 'dataset-v3')
        : join(tmpdir(), `faibotic-v3-${process.pid}`);
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
    const frames = await writeSample(new FsStore(join(root, 'dataset')));
    writeFileSync(
      join(root, 'source.json'),
      JSON.stringify({ meta: META, episodes: EPISODES, frames }),
    );
    if (dir === undefined || dir === '') rmSync(root, { recursive: true, force: true });
  });
});
