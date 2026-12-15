// SPDX-License-Identifier: Apache-2.0
// Dataset trên máy (PLAN 3.13): xem trước khôi phục nêu đúng episode bị loại như `recoverDataset` thật sẽ loại
// (đối chiếu trên cùng kho), xem trước không xoá gì; file tải lên không gồm `.faibotic/`; xin lưu bền.
import {
  MARKER_PATH,
  MemoryStore,
  datasetFiles,
  recoverDataset,
} from '@faibotic/lerobot-compat/dataset-v3';
import { describe, expect, it } from 'vitest';
import { diskOn, previewRecovery, requestPersist } from './disk.ts';

const enc = new TextEncoder();
const B = enc.encode('x');

/** Kho có `k` episode đã chốt và file đánh dấu `phase`/`episode` (nếu có). */
async function store(
  k: number,
  marker: { phase: 'idle' | 'recording' | 'saving'; episode: number } | null,
  extra: readonly string[] = [],
): Promise<MemoryStore> {
  const s = new MemoryStore();
  if (k > 0) {
    const info = {
      codebase_version: 'v3.0',
      fps: 30,
      robot_type: 'so101_follower',
      total_episodes: k,
      total_frames: k * 10,
      features: {},
    };
    await s.write('meta/info.json', enc.encode(JSON.stringify(info)));
    await s.write('meta/tasks.parquet', B);
    for (let i = 0; i < k; i++) {
      const f = String(i).padStart(3, '0');
      await s.write(`data/chunk-000/file-${f}.parquet`, B);
      await s.write(`meta/episodes/chunk-000/file-${f}.parquet`, B);
    }
  }
  if (marker !== null)
    await s.write(
      MARKER_PATH,
      enc.encode(JSON.stringify({ version: 1, repoId: 'lab/a', ...marker, at: 0 })),
    );
  for (const p of extra) await s.write(p, B);
  return s;
}

describe('previewRecovery', () => {
  it.each([
    ['đang ghi episode kế tiếp', 2, { phase: 'recording', episode: 2 }, 2],
    ['đang lưu episode kế tiếp', 3, { phase: 'saving', episode: 3 }, 3],
    ['đóng đúng cách', 2, { phase: 'idle', episode: 2 }, null],
    ['chưa chốt episode nào, chết ở episode 0', 0, { phase: 'recording', episode: 0 }, 0],
    ['không có đánh dấu', 2, null, null],
  ] as const)('%s: khớp recoverDataset', async (_n, k, marker, lost) => {
    const extra =
      marker !== null && marker.phase !== 'idle' ? ['data/chunk-000/file-009.parquet'] : [];
    const s = await store(k, marker, extra);
    const disk = diskOn(
      () => import('@faibotic/lerobot-compat/dataset-v3'),
      () => Promise.resolve(s),
      (l) =>
        Promise.resolve({
          list: () => Promise.resolve([]),
          recover: () => l.recoverDataset(s),
          clear: () => Promise.resolve(),
          verify: () => Promise.resolve(),
        }),
    );
    const before = await s.list('');
    const p = await disk.preview('lab/a');
    expect(await s.list('')).toEqual(before);
    expect(p).toEqual({ kept: k, lostEpisode: lost });
    const r = await recoverDataset(s);
    expect(r.lostEpisode).toBe(p.lostEpisode);
    expect(r.episodes).toBe(p.kept);
  });

  it('kho lạ (không dấu, chưa chốt, có file dataset): xem trước báo unknownLayout, recoverDataset từ chối, không xoá gì', async () => {
    const s = await store(0, null, [
      'data/chunk-000/file-000.parquet',
      'meta/tasks.parquet',
      'data/chunk-000/file-000.parquet.crswap',
    ]);
    const disk = diskOn(
      () => import('@faibotic/lerobot-compat/dataset-v3'),
      () => Promise.resolve(s),
      () => Promise.reject(new Error('không dùng')),
    );
    const before = await s.list('');
    expect(await disk.preview('lab/a')).toEqual({
      kept: 0,
      lostEpisode: null,
      unknownLayout: true,
    });
    await expect(recoverDataset(s)).rejects.toMatchObject({
      code: 'dataset.state',
      detail: { reason: 'unknown_layout' },
    });
    expect(await s.list('')).toEqual(before);
  });

  it('kho chỉ có file tạm: không phải kho lạ', async () => {
    const s = await store(0, null, ['data/chunk-000/file-000.parquet.crswap']);
    const disk = diskOn(
      () => import('@faibotic/lerobot-compat/dataset-v3'),
      () => Promise.resolve(s),
      () => Promise.reject(new Error('không dùng')),
    );
    expect(await disk.preview('lab/a')).toEqual({ kept: 0, lostEpisode: null });
  });

  it('đánh dấu hỏng (episode -1): loại episode ngay sau số đã chốt', () => {
    expect(
      previewRecovery({ marker: { phase: 'recording', episode: -1 }, totalEpisodes: 4 }),
    ).toEqual({ kept: 4, lostEpisode: 4 });
  });
});

describe('files', () => {
  it('chỉ file dataset v3: bỏ .faibotic/ và file tạm', async () => {
    const s = await store(1, { phase: 'idle', episode: 1 }, [
      'data/chunk-000/file-001.parquet.faibotic-tmp',
    ]);
    const disk = diskOn(
      () => import('@faibotic/lerobot-compat/dataset-v3'),
      () => Promise.resolve(s),
      (l) =>
        Promise.resolve({
          list: () => Promise.resolve([]),
          recover: () => l.recoverDataset(s),
          clear: () => Promise.resolve(),
          verify: () => Promise.resolve(),
        }),
    );
    const files = await disk.files('lab/a');
    expect(files).toEqual(await datasetFiles(s));
    expect(files.some((f) => f.startsWith('.faibotic/'))).toBe(false);
    expect(files.some((f) => f.endsWith('.faibotic-tmp'))).toBe(false);
    expect(files).toContain('meta/info.json');
  });
});

describe('verify', () => {
  it('EC.D.1: kho hỏng: verifyDataset ném dataset.io có đường dẫn, không sửa kho', async () => {
    const s = await store(1, null);
    const pq = await import('parquet-wasm');
    const disk = diskOn(
      () => import('@faibotic/lerobot-compat/dataset-v3'),
      () => Promise.resolve(s),
      (l) =>
        Promise.resolve({
          list: () => Promise.resolve([]),
          recover: () => l.recoverDataset(s),
          clear: () => Promise.resolve(),
          verify: () => l.verifyDataset(s, l.parquetDecoder(pq)),
        }),
    );
    const before = await s.list('');
    await expect(disk.verify('lab/a')).rejects.toMatchObject({
      code: 'dataset.io',
      detail: { reason: 'corrupt', path: 'meta/tasks.parquet' },
    });
    expect(await s.list('')).toEqual(before);
  });
});

describe('requestPersist', () => {
  it('đã giữ thì không xin lại; bị từ chối trả false; không hỗ trợ trả null', async () => {
    let asked = 0;
    const persist = () => {
      asked++;
      return Promise.resolve(false);
    };
    expect(await requestPersist({ persisted: () => Promise.resolve(true), persist })).toBe(true);
    expect(asked).toBe(0);
    expect(await requestPersist({ persisted: () => Promise.resolve(false), persist })).toBe(false);
    expect(asked).toBe(1);
    expect(await requestPersist({})).toBeNull();
    expect(await requestPersist({ persist: () => Promise.reject(new Error('không cho')) })).toBe(
      false,
    );
  });
});
