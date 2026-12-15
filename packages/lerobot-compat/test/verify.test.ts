// SPDX-License-Identifier: Apache-2.0
// `verifyDataset` và `inspectMp4` (EC.D.1, EC.D.2): dataset hợp lệ qua, mp4 đếm khung từ box thật (Mediabunny, FFmpeg),
// lỗi mang mã `dataset.io` và đường dẫn. Đo thời gian trên dataset 50 episode khi `VERIFY_PERF=1`.
/// <reference types="node" />
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import * as parquetWasm from 'parquet-wasm';
import { describe, expect, it } from 'vitest';
import { ec } from '../../../tooling/ec/index.ts';
import { v0_6_1 } from '../src/index.ts';
import * as datasetV3 from '../src/dataset-v3/index.ts';
import { fakeVideo } from './ec/invariants.ts';
import { fakeMp4 } from './fake-mp4.ts';
import { ffmpegVideo, hasFfmpeg } from './ffmpeg-video.ts';

const encodeParquet = datasetV3.parquetEncoder(parquetWasm);
const decodeParquet = datasetV3.parquetDecoder(parquetWasm);

async function build(
  plan: readonly number[],
  video: datasetV3.VideoBackend = fakeVideo,
): Promise<datasetV3.MemoryStore> {
  const meta = v0_6_1.m1LiteDatasetMeta({ repoId: 'lab/verify' });
  const dim = meta.features['action']?.shape[0] ?? 0;
  const cams = Object.entries(meta.features).filter(([, f]) => f.dtype === 'video');
  const store = new datasetV3.MemoryStore();
  const w = datasetV3.createV3Writer({ store, encodeParquet, video, maxEncodeQueue: 1e6 });
  await w.begin(meta);
  for (const [e, n] of plan.entries()) {
    for (let i = 0; i < n; i++) {
      const v = Float32Array.from({ length: dim }, (_, j) => (e + i + j) % 50);
      const images = Object.fromEntries(
        cams.map(([key, f]) => {
          const [h = 0, wd = 0] = f.shape;
          const frame = { displayWidth: wd, displayHeight: h, seed: i, close() {} };
          const env = { frame: frame as unknown as VideoFrame, camera: key.slice(19), tick: i };
          return [key, { ...env, tCaptureMs: i * 33 }];
        }),
      );
      w.addFrame({ values: { action: v, 'observation.state': v }, images, t: i * 33 });
    }
    await w.endEpisode(`bài ${e % 3}`);
  }
  await w.finalize();
  return store;
}

async function rejection(p: Promise<unknown>): Promise<datasetV3.DatasetError> {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(datasetV3.DatasetError);
  return e as datasetV3.DatasetError;
}

describe('inspectMp4', () => {
  it(ec('EC.D.2', 'mp4 Mediabunny: số khung, rộng, cao đọc từ moov/stsz'), async () => {
    const mp4 = await fakeMp4({ width: 640, height: 480, fps: 30 }, 7);
    expect(datasetV3.inspectMp4(mp4)).toMatchObject({
      frames: 7,
      width: 640,
      height: 480,
      codec: 'avc1',
    });
  });

  it.runIf(hasFfmpeg())(ec('EC.D.2', 'mp4 FFmpeg libx264 thật: số khung khớp'), async () => {
    const track = ffmpegVideo.open({ codec: 'h264', width: 64, height: 48, fps: 30 });
    for (let i = 0; i < 9; i++) {
      const f = { displayWidth: 64, displayHeight: 48, seed: i, close() {} };
      track.encode(f as unknown as VideoFrame, i);
    }
    expect(datasetV3.inspectMp4(await track.finish())).toMatchObject({
      frames: 9,
      width: 64,
      height: 48,
    });
  });

  it(ec('EC.D.1', 'mp4 cắt cụt, rỗng, box sai cỡ: Mp4StructureError'), async () => {
    const mp4 = await fakeMp4({ width: 64, height: 48, fps: 30 }, 5);
    for (const bad of [
      new Uint8Array(0),
      mp4.slice(0, mp4.byteLength - 1),
      mp4.slice(0, 40),
      new TextEncoder().encode('mp4:64x48:5'),
    ]) {
      expect(() => datasetV3.inspectMp4(bad)).toThrow(datasetV3.Mp4StructureError);
    }
  });
});

describe('verifyDataset', () => {
  it(
    ec('EC.D.2', 'dataset hợp lệ: trả số episode, khung, file đã kiểm; không sửa kho'),
    async () => {
      const store = await build([4, 3, 5]);
      const before = new Map([...store.files].map(([p, d]) => [p, d.slice()]));
      const r = await datasetV3.verifyDataset(store, decodeParquet);
      expect(r).toMatchObject({ episodes: 3, frames: 12 });
      expect(r.files).toContain('meta/stats.json');
      expect(r.files.filter((p) => p.endsWith('.mp4'))).toHaveLength(9);
      expect(r.bytes).toBeGreaterThan(0);
      expect(store.files).toEqual(before);
    },
  );

  it(ec('EC.D.2', 'dataset do LeRobot 0.6.1 ghi (3 episode một file): hợp lệ'), async () => {
    const root = join(import.meta.dirname, '../../../tools/compat/fixtures/dataset_v3_python');
    const store = new datasetV3.MemoryStore();
    const walk = (d: string): void => {
      for (const ent of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, ent.name);
        if (ent.isDirectory()) walk(p);
        else void store.write(relative(root, p).split(sep).join('/'), readFileSync(p));
      }
    };
    walk(root);
    expect(await datasetV3.verifyDataset(store, decodeParquet)).toMatchObject({
      episodes: 3,
      frames: 9,
    });
  });

  it(ec('EC.D.2', 'lỗi: dataset.io, đường dẫn đầu thông điệp và detail.path, reason'), async () => {
    const store = await build([4, 3]);
    const mp4 = 'videos/observation.images.forward/chunk-000/file-001.mp4';
    await store.write(mp4, await fakeMp4({ width: 640, height: 480, fps: 30 }, 2));
    let e = await rejection(datasetV3.verifyDataset(store, decodeParquet));
    expect(e.code).toBe('dataset.io');
    expect(e.message.startsWith(`${mp4}: mp4 có 2 khung`)).toBe(true);
    expect(e.detail).toMatchObject({ reason: 'corrupt', path: mp4, frames: 2, expected: 3 });
    await store.remove(mp4);
    e = await rejection(datasetV3.verifyDataset(store, decodeParquet));
    expect(e.detail).toMatchObject({ reason: 'missing_files', path: mp4 });
  });

  it(ec('EC.D.2', 'mp4 sai cỡ ảnh so với info.json: từ chối'), async () => {
    const store = await build([3]);
    const mp4 = 'videos/observation.images.wrist_left/chunk-000/file-000.mp4';
    await store.write(mp4, await fakeMp4({ width: 320, height: 240, fps: 30 }, 3));
    const e = await rejection(datasetV3.verifyDataset(store, decodeParquet));
    expect(e.message).toContain(`${mp4}: mp4 320×240`);
  });

  it(
    ec('EC.D.2', 'file data thừa không thuộc episode nào: từ chối (LeRobot nạp mọi file data/)'),
    async () => {
      const store = await build([3, 2]);
      const extra = 'data/chunk-000/file-000.parquet';
      const copy = 'data/chunk-000/file-001.parquet';
      // Episode 1 trỏ tới file-001; chép file-000 đè lên làm trùng episode 0 ở file khác.
      await store.write(copy, (await store.read(extra)) as Uint8Array);
      const e = await rejection(datasetV3.verifyDataset(store, decodeParquet));
      expect(e.message.startsWith(copy)).toBe(true);
    },
  );

  it(
    ec('EC.D.1', 'stats.json UTF-8 hỏng trong tên khoá: từ chối (không thay bằng U+FFFD)'),
    async () => {
      const store = await build([3]);
      const raw = (await store.read('meta/stats.json')) as Uint8Array;
      const at = new TextDecoder().decode(raw).indexOf('"action"') + 2;
      const bad = raw.slice();
      bad[at] = (bad[at] ?? 0) ^ 0xff;
      await store.write('meta/stats.json', bad);
      const e = await rejection(datasetV3.verifyDataset(store, decodeParquet));
      expect(e.detail).toMatchObject({ path: 'meta/stats.json' });
    },
  );

  it.runIf(process.env['VERIFY_PERF'] === '1')(
    'đo: 50 episode × 300 khung × 3 camera 640×480',
    async () => {
      const t0 = performance.now();
      const store = await build(Array.from({ length: 50 }, () => 300));
      const t1 = performance.now();
      let bytes = 0;
      for (const d of store.files.values()) bytes += d.byteLength;
      const runs: number[] = [];
      for (let i = 0; i < 5; i++) {
        const s = performance.now();
        await datasetV3.verifyDataset(store, decodeParquet);
        runs.push(performance.now() - s);
      }
      const s = performance.now();
      const w = datasetV3.createV3Writer({
        store,
        encodeParquet,
        decodeParquet,
        video: fakeVideo,
      });
      await w.open(v0_6_1.m1LiteDatasetMeta({ repoId: 'lab/verify' }), { resume: true });
      const resume = performance.now() - s;
      runs.sort((a, b) => a - b);
      console.info(
        `VERIFY_PERF dựng ${(t1 - t0).toFixed(0)} ms, ${store.files.size} file, ${(bytes / 1e6).toFixed(1)} MB; ` +
          `verify trung vị ${runs[2]?.toFixed(0)} ms (min ${runs[0]?.toFixed(0)}, max ${runs[4]?.toFixed(0)}); ` +
          `open resume ${resume.toFixed(0)} ms`,
      );
    },
    600_000,
  );
});
