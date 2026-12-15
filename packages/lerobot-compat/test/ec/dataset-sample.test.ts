// SPDX-License-Identifier: Apache-2.0
// Mẫu dùng bộ kiểm dữ liệu (./invariants.ts) cho EC.D.3: ghi tiếp một dataset M1 bản gọn bằng cấu hình lệch chiều
// (12 ↔ 16) bị từ chối, nêu trường lệch, kho trùng từng byte và các episode đã chốt không đổi.
import * as parquetWasm from 'parquet-wasm';
import { describe, expect, it } from 'vitest';
import type { DatasetMeta } from '@faibotic/contracts';
import { contractCode, ec } from '../../../../tooling/ec/index.ts';
import { v0_6_1 } from '../../src/index.ts';
import * as datasetV3 from '../../src/dataset-v3/index.ts';
import {
  committedDiff,
  digestDiff,
  fakeVideo,
  markerState,
  snapshotCommitted,
  storeDigest,
} from './invariants.ts';

const encodeParquet = datasetV3.parquetEncoder(parquetWasm);
const decodeParquet = datasetV3.parquetDecoder(parquetWasm);

const DI_DONG = v0_6_1.m1LiteDatasetMeta({ repoId: 'lab/ec-d3' });
const TRAM_BAN = v0_6_1.m1LiteDatasetMeta({ repoId: 'lab/ec-d3', mode: 'tram_ban' });

function dimOf(meta: DatasetMeta): number {
  return meta.features['action']?.shape[0] ?? 0;
}

/** Ghi `eps` episode, mỗi episode `n` khung, đủ camera của meta (khung giả). */
async function writeDataset(meta: DatasetMeta, eps: number, n: number) {
  const store = new datasetV3.MemoryStore();
  const w = datasetV3.createV3Writer({ store, encodeParquet, video: fakeVideo });
  await w.begin(meta);
  const cams = Object.entries(meta.features).filter(([, f]) => f.dtype === 'video');
  const d = dimOf(meta);
  for (let e = 0; e < eps; e++) {
    for (let i = 0; i < n; i++) {
      const v = Float32Array.from({ length: d }, (_, j) => (e * 100 + i * 10 + j) % 90);
      const images = Object.fromEntries(
        cams.map(([key, f]) => {
          const [h = 0, wd = 0] = f.shape;
          const frame = { displayWidth: wd, displayHeight: h, seed: i, close() {} };
          return [
            key,
            {
              frame: frame as unknown as VideoFrame,
              camera: key.slice(19),
              tick: i,
              tCaptureMs: i * 33,
            },
          ];
        }),
      );
      w.addFrame({ values: { action: v, 'observation.state': v }, images, t: i * 33 });
    }
    await w.endEpisode(`bài ${e}`);
  }
  await w.finalize();
  return store;
}

describe('EC.D.3 (mẫu dùng bộ kiểm dữ liệu): chiều state/action lệch cấu hình', () => {
  for (const [name, written, other] of [
    ['12 chiều, ghi tiếp bằng cấu hình 16', TRAM_BAN, DI_DONG],
    ['16 chiều, ghi tiếp bằng cấu hình 12', DI_DONG, TRAM_BAN],
  ] as const) {
    it(ec('EC.D.3', `dataset ${name}: từ chối, nêu trường lệch, kho trùng từng byte`), async () => {
      const store = await writeDataset(written, 2, 4);
      const digest = await storeDigest(store);
      const before = await snapshotCommitted(store, decodeParquet);
      expect(before.totalEpisodes).toBe(2);
      expect(before.episodes.size).toBe(2);

      const w = datasetV3.createV3Writer({ store, encodeParquet, decodeParquet, video: fakeVideo });
      let err: unknown = null;
      try {
        await w.open(other, { resume: true });
      } catch (e) {
        err = e;
      }
      console.info(
        `EC.D.3 ${name}: ${contractCode(err) ?? String(err)}: ${(err as Error | null)?.message ?? ''}`,
      );
      expect(contractCode(err)).toMatch(/^dataset\./);
      // nêu trường lệch: robot_type hoặc số chiều của action/observation.state
      expect((err as Error).message).toMatch(/robot_type|action|observation\.state|shape/);

      expect(digestDiff(digest, await storeDigest(store))).toEqual([]);
      expect(committedDiff(before, await snapshotCommitted(store, decodeParquet))).toEqual([]);
      expect(await markerState(store)).toEqual({ marker: null, temp: [] });
    });
  }
});
