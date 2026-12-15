// SPDX-License-Identifier: Apache-2.0
// T3.5: writer TS ghi lại dataset cùng đặc trưng, fps, số khung và task với dataset do `lerobot-record` ghi trên
// bus ảo (tools/compat/tests/test_record_vbus.py gọi file này với T35_DIR). Bộ mã hoá video giả: các trường codec
// đã ghi lệch (H.264 WebCodecs so với AV1 của LeRobot) không nằm trong phép so.
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as parquetWasm from 'parquet-wasm';
import { describe, it } from 'vitest';
import type { DatasetFrame, DatasetMeta, FrameEnvelope } from '@faibotic/contracts';
import * as datasetV3 from '../src/dataset-v3/index.ts';
import { fakePixels } from './fake-pixels.ts';
import { FsStore } from './fs-store.ts';

interface Source {
  readonly meta: DatasetMeta;
  readonly episodes: readonly [number, string][];
  /** Giá trị từng khung (theo `index` toàn cục) của mỗi đặc trưng số, lấy từ parquet của `lerobot-record`. */
  readonly values: Readonly<Record<string, readonly (readonly number[])[]>>;
}

const dir = process.env['T35_DIR'];

describe('T3.5: ghi lại dataset của lerobot-record bằng writer TS', () => {
  it.runIf(dir !== undefined && dir !== '')('ghi T35_DIR/ts', async () => {
    const root = dir as string;
    const src = JSON.parse(readFileSync(join(root, 'source.json'), 'utf8')) as Source;
    const video: datasetV3.VideoBackend = {
      supported: () => Promise.resolve(true),
      open: () => {
        let n = 0;
        return {
          encode: () => void (n += 1),
          queue: 0,
          bytes: 0,
          fullRange: false,
          error: null,
          finish: () => Promise.resolve(new TextEncoder().encode(`mp4:${n}`)),
          abort: () => undefined,
        };
      },
      pixels: fakePixels,
    };
    const w = datasetV3.createV3Writer({
      store: new FsStore(join(root, 'ts')),
      encodeParquet: datasetV3.parquetEncoder(parquetWasm),
      video,
      maxEncodeQueue: 100_000,
    });
    await w.open(src.meta);
    const { features } = src.meta;
    let g = 0;
    for (const [n, task] of src.episodes) {
      for (let i = 0; i < n; i++, g++) {
        const values: Record<string, Float32Array> = {};
        const images: Record<string, FrameEnvelope> = {};
        for (const [k, f] of Object.entries(features)) {
          if (f.dtype === 'video') {
            const [h, wd] = f.shape as [number, number, number];
            images[k] = {
              frame: {
                displayWidth: wd,
                displayHeight: h,
                seed: g,
                close: () => undefined,
              } as unknown as VideoFrame,
              camera: k.replace(datasetV3.IMAGES_PREFIX, ''),
              tick: i,
              tCaptureMs: i * 33,
            };
          } else values[k] = Float32Array.from(src.values[k]?.[g] ?? []);
        }
        const frame: DatasetFrame = { values, images, t: i * 33 };
        w.addFrame(frame);
      }
      await w.endEpisode(task);
    }
    await w.finalize();
  });
});
