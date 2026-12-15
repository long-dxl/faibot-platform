// SPDX-License-Identifier: Apache-2.0
// C9: lớp giả cài đủ `DatasetWriter`/`DatasetStore` thì biên dịch được; mã lỗi đúng miền `dataset`.
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { FrameEnvelope } from '../ui/camera.ts';
import {
  DATASET_CODEBASE_VERSION,
  DATASET_ERROR_CODES,
  DEFAULT_VIDEO_CODEC,
  type DatasetBeginOptions,
  type DatasetFrame,
  type DatasetHandle,
  type DatasetMeta,
  type DatasetRecovery,
  type DatasetStorage,
  type DatasetStore,
  type DatasetSummary,
  type DatasetWriter,
  type DatasetWriterStatus,
  type EpisodeResult,
  type FeatureSpec,
} from './dataset.ts';

class MemoryStore implements DatasetStore {
  readonly files = new Map<string, Uint8Array>();
  write(path: string, data: Uint8Array): Promise<void> {
    this.files.set(path, data);
    return Promise.resolve();
  }
  read(path: string): Promise<Uint8Array | null> {
    return Promise.resolve(this.files.get(path) ?? null);
  }
  remove(path: string): Promise<void> {
    this.files.delete(path);
    return Promise.resolve();
  }
  list(prefix: string): Promise<string[]> {
    return Promise.resolve([...this.files.keys()].filter((p) => p.startsWith(prefix)));
  }
}

class CountingWriter implements DatasetWriter {
  frames = 0;
  episodes = 0;
  begin(_meta: DatasetMeta, _opts?: DatasetBeginOptions): Promise<void> {
    return Promise.resolve();
  }
  open(meta: DatasetMeta, _opts?: DatasetBeginOptions): Promise<DatasetHandle> {
    return Promise.resolve({ repoId: meta.repoId, totalEpisodes: 0, totalFrames: 0, files: [] });
  }
  addFrame(_frame: DatasetFrame): void {
    this.frames += 1;
  }
  status(): DatasetWriterStatus {
    return {
      open: this.frames > 0,
      episodeFrames: this.frames,
      episodes: this.episodes,
      totalFrames: 0,
      encodeQueue: 0,
      bufferedBytes: 0,
      droppedFrames: 0,
      error: null,
    };
  }
  endEpisode(_task: string): Promise<EpisodeResult> {
    const r = { index: this.episodes, frames: this.frames };
    this.episodes += 1;
    this.frames = 0;
    return Promise.resolve(r);
  }
  discardEpisode(): void {
    this.frames = 0;
  }
  finalize(): Promise<DatasetHandle> {
    return Promise.resolve({
      repoId: 'a/b',
      totalEpisodes: this.episodes,
      totalFrames: 0,
      files: [],
    });
  }
}

describe('C9 dataset', () => {
  it('lớp giả cài đủ giao diện', async () => {
    const w: DatasetWriter = new CountingWriter();
    const features: FeatureSpec = {
      action: { dtype: 'float32', shape: [6], names: ['a', 'b', 'c', 'd', 'e', 'f'] },
    };
    await w.begin({ repoId: 'a/b', robotType: 'so_follower', fps: 30, features });
    w.addFrame({ values: { action: new Float32Array(6) }, t: 0 });
    expect(await w.endEpisode('task')).toStrictEqual({ index: 0, frames: 1 });
    const s: DatasetStore = new MemoryStore();
    await s.write('meta/info.json', new Uint8Array([1]));
    expect(await s.list('meta/')).toStrictEqual(['meta/info.json']);
  });

  it('hằng và mã lỗi', () => {
    expect(DATASET_CODEBASE_VERSION).toBe('v3.0');
    for (const c of DATASET_ERROR_CODES) expect(c.startsWith('dataset.')).toBe(true);
    expectTypeOf<DatasetFrame['values']>().toEqualTypeOf<Readonly<Record<string, Float32Array>>>();
  });

  it('v0.1: ảnh qua FrameEnvelope, codec mặc định h264, ba mã lỗi mới, status là dữ liệu thuần', () => {
    expect(DEFAULT_VIDEO_CODEC).toBe('h264');
    expectTypeOf<NonNullable<DatasetFrame['images']>>().toEqualTypeOf<
      Readonly<Record<string, FrameEnvelope>>
    >();
    expectTypeOf<NonNullable<DatasetMeta['video']>['codec']>().toEqualTypeOf<'h264' | 'av1'>();
    for (const c of ['dataset.encode_failed', 'dataset.codec_unsupported', 'dataset.realtime']) {
      expect(DATASET_ERROR_CODES).toContain(c);
    }
    const s = new CountingWriter().status();
    expect(structuredClone(s)).toStrictEqual(s);
  });

  it('v0.2 chỉ thêm: begin vẫn trả Promise<void>, open tuỳ chọn trả handle', () => {
    expectTypeOf<ReturnType<DatasetWriter['begin']>>().toEqualTypeOf<Promise<void>>();
    expectTypeOf<DatasetWriter['open']>().toEqualTypeOf<
      ((meta: DatasetMeta, opts?: DatasetBeginOptions) => Promise<DatasetHandle>) | undefined
    >();
    // Writer bản 2 (không có `open`) vẫn thoả giao diện.
    expectTypeOf<Omit<DatasetWriter, 'open'>>().toExtend<DatasetWriter>();
    const c = new CountingWriter();
    const v2: Omit<DatasetWriter, 'open'> = {
      begin: (m, o) => c.begin(m, o),
      addFrame: (f) => c.addFrame(f),
      endEpisode: (t) => c.endEpisode(t),
      discardEpisode: () => c.discardEpisode(),
      status: () => c.status(),
      finalize: () => c.finalize(),
    };
    const w: DatasetWriter = v2;
    expect('open' in w).toBe(false);
  });

  it('v0.2: open trả handle kèm recovery, khoá kho tuỳ chọn, DatasetStorage là dữ liệu thuần', async () => {
    const h = await new CountingWriter().open({
      repoId: 'a/b',
      robotType: 'so_follower',
      fps: 30,
      features: {},
    });
    expect(h.totalEpisodes).toBe(0);
    const rec: DatasetRecovery = {
      state: 'recovered',
      episodes: 5,
      frames: 300,
      lostEpisode: 5,
      removed: ['data/chunk-000/file-005.parquet'],
    };
    const handle: DatasetHandle = { ...h, recovery: rec };
    expect(structuredClone(handle)).toStrictEqual(handle);
    const sum: DatasetSummary = {
      repoId: 'a/b',
      fps: 30,
      robotType: 'so_follower',
      totalEpisodes: 5,
      totalFrames: 300,
      codec: 'h264',
      bytes: 1,
      needsRecovery: false,
      episodes: [{ index: 0, frames: 60, tasks: ['x'] }],
    };
    expect(structuredClone(sum)).toStrictEqual(sum);
    expectTypeOf<DatasetStore['lock']>().toEqualTypeOf<
      (() => Promise<{ release(): void }>) | undefined
    >();
    expectTypeOf<ReturnType<DatasetStorage['clear']>>().toEqualTypeOf<Promise<void>>();
  });
});
