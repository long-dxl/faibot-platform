// SPDX-License-Identifier: Apache-2.0
// EC.P.2 (vế dữ liệu): ghi episode 0 và chốt, ghi tiếp episode 1, rút USB giữa episode 1. Episode 0 còn nguyên từng
// byte; episode 1 bị bỏ (runtime bỏ episode: `discardEpisode`) hoặc bị đánh dấu rồi loại (tab chết cùng lúc: khôi
// phục). Phần runtime của EC.P.2 (fault, bỏ episode, `bus.disconnected`): packages/runtime/test/record.test.ts T3.11f.
import * as parquetWasm from 'parquet-wasm';
import { describe, expect, it } from 'vitest';
import type { DatasetMeta } from '@faibotic/contracts';
import { ec } from '../../../../tooling/ec/index.ts';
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
const NAMES = ['height', 'width', 'channels'];
const META: DatasetMeta = {
  repoId: 'lab/ec-p2',
  robotType: 'so_follower',
  fps: 30,
  features: {
    action: { dtype: 'float32', shape: [2], names: ['a.pos', 'b.pos'] },
    'observation.state': { dtype: 'float32', shape: [2], names: ['a.pos', 'b.pos'] },
    'observation.images.up': { dtype: 'video', shape: [48, 64, 3], names: NAMES },
  },
};

function addFrames(w: ReturnType<typeof datasetV3.createV3Writer>, base: number, n: number): void {
  for (let i = 0; i < n; i++) {
    const k = base + i;
    w.addFrame({
      values: {
        action: Float32Array.of(k, -k),
        'observation.state': Float32Array.of(k / 2, k * 2),
      },
      images: {
        'observation.images.up': {
          frame: {
            displayWidth: 64,
            displayHeight: 48,
            seed: k,
            close() {},
          } as unknown as VideoFrame,
          camera: 'up',
          tick: k,
          tCaptureMs: k * 33,
        },
      },
      t: k * 33,
    });
  }
}

/** Episode 0 đã chốt, episode 1 đang ghi (`n1` khung, chưa chốt). Writer còn mở: kho ở trạng thái "đang ghi". */
async function midSecondEpisode(n1: number) {
  const store = new datasetV3.MemoryStore();
  const w = datasetV3.createV3Writer({ store, encodeParquet, decodeParquet, video: fakeVideo });
  await w.begin(META);
  addFrames(w, 0, 5);
  await w.endEpisode('bài 0');
  const committed = {
    digest: await storeDigest(store),
    snap: await snapshotCommitted(store, decodeParquet),
  };
  addFrames(w, 100, n1);
  return { store, w, committed };
}

describe('EC.P.2: rút USB giữa episode thứ hai, episode thứ nhất còn nguyên', () => {
  it(
    ec(
      'EC.P.2',
      'runtime bỏ episode dở (discardEpisode): episode 0 từng byte, không file của episode 1',
    ),
    async () => {
      const { store, w, committed } = await midSecondEpisode(4);
      w.discardEpisode();
      const snap = await snapshotCommitted(store, decodeParquet);
      expect(snap.totalEpisodes).toBe(1);
      expect(committedDiff(committed.snap, snap)).toEqual([]);
      // mọi file đã có sau khi chốt episode 0 còn nguyên từng byte; không file nào của episode 1
      const after = await storeDigest(store);
      const lost = digestDiff(committed.digest, after).filter(
        (d) => !d.endsWith('.faibotic/open.json'),
      );
      expect(lost).toEqual([]);
      expect(await markerState(store)).toMatchObject({ temp: [] });
      // episode kế ghi vào đúng chỉ số 1
      addFrames(w, 200, 3);
      expect(await w.endEpisode('bài 1')).toMatchObject({ index: 1, frames: 3 });
      await w.finalize();
    },
  );

  it(
    ec(
      'EC.P.2',
      'tab chết cùng lúc rút USB: dấu ghi dở báo episode 1; khôi phục bỏ episode 1, episode 0 từng byte',
    ),
    async () => {
      const { store, committed } = await midSecondEpisode(4);
      // chụp kho đúng lúc "rút USB": writer cũ bị bỏ mặc, kho mới mở lại
      const dead = new datasetV3.MemoryStore();
      for (const [p, d] of store.files) void dead.write(p, d.slice());
      const m = await markerState(dead);
      expect(m.marker).toMatchObject({ phase: 'recording', episode: 1 });

      const rec = await datasetV3.recoverDataset(dead, {
        decode: decodeParquet,
        encode: encodeParquet,
      });
      expect(rec).toMatchObject({ state: 'recovered', episodes: 1, lostEpisode: 1 });
      expect(committedDiff(committed.snap, await snapshotCommitted(dead, decodeParquet))).toEqual(
        [],
      );
      const lost = digestDiff(committed.digest, await storeDigest(dead)).filter(
        (d) => !d.endsWith('.faibotic/open.json'),
      );
      expect(lost).toEqual([]);
      expect(await markerState(dead)).toEqual({ marker: null, temp: [] });
    },
  );
});
