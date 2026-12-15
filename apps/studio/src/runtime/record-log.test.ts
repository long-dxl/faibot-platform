// SPDX-License-Identifier: Apache-2.0
// Nhật ký ghi dựng từ `runtime.record`: episode đã lưu, đã bỏ (kèm lý do), dataset trên máy.
import { describe, expect, it } from 'vitest';
import type { RecordStatus } from './record.ts';
import {
  applyStatus,
  datasetBytes,
  EMPTY_LOG,
  finalizedDataset,
  openedDataset,
  removedDataset,
  type RecordLog,
} from './record-log.ts';

const base: RecordStatus = {
  phase: 'ready',
  t: 0,
  repoId: 'lab/a',
  episodeIndex: null,
  frames: 0,
  episodes: 0,
  totalFrames: 0,
  heldFrames: 0,
  reusedImages: 0,
  encodeQueue: 0,
  imageLagP95Ms: null,
  storage: null,
};

function run(seq: Partial<RecordStatus>[], task = 'gắp'): RecordLog {
  let log = openedDataset(EMPTY_LOG, 'lab/a', 30, [
    { name: 'up', width: 640, height: 480, fps: 30 },
  ]);
  let prev: RecordStatus | null = null;
  for (const p of seq) {
    const next = { ...base, ...p };
    log = applyStatus(log, prev, next, task);
    prev = next;
  }
  return log;
}

describe('record-log', () => {
  it('ghi rồi lưu: episode vào dataset với task', () => {
    const log = run([
      {},
      { phase: 'recording', episodeIndex: 0, frames: 10 },
      { phase: 'recording', episodeIndex: 0, frames: 40 },
      { phase: 'saving', episodeIndex: 0, frames: 0 },
      { phase: 'ready', episodes: 1, lastEpisode: { index: 0, frames: 42 } },
    ]);
    expect(log.takes).toEqual([
      { repoId: 'lab/a', index: 0, task: 'gắp', frames: 42, outcome: 'saved' },
    ]);
    expect(log.datasets[0]!.episodes).toEqual([{ index: 0, task: 'gắp', frames: 42 }]);
    expect(datasetBytes(log.datasets[0]!)).toBeGreaterThan(42 * 9000);
  });

  it('runtime bỏ episode: ghi lý do; người dùng bỏ: không lý do; chỉ số dùng lại', () => {
    const err = { code: 'dataset.realtime' as const, message: '', detail: { kind: 'gap' } };
    const log = run([
      {},
      { phase: 'recording', episodeIndex: 0, frames: 5 },
      { phase: 'ready', error: err },
      { phase: 'recording', episodeIndex: 0, frames: 3 },
      { phase: 'ready' },
      { phase: 'recording', episodeIndex: 0, frames: 3 },
    ]);
    expect(log.takes.map((t) => t.outcome)).toEqual(['recording']);
    const log2 = run([
      {},
      { phase: 'recording', episodeIndex: 0, frames: 5 },
      { phase: 'ready', error: err },
    ]);
    expect(log2.takes[0]).toMatchObject({ outcome: 'discarded', reason: err });
    const log3 = run([{}, { phase: 'recording', episodeIndex: 0 }, { phase: 'ready' }]);
    expect(log3.takes[0]!.outcome).toBe('discarded');
    expect(log3.takes[0]!.reason).toBeUndefined();
    expect(log3.datasets[0]!.episodes).toEqual([]);
  });

  it('chốt và dọn dataset', () => {
    let log = run([]);
    log = finalizedDataset(log, {
      repoId: 'lab/a',
      totalEpisodes: 0,
      totalFrames: 0,
      files: ['x'],
    });
    expect(log.datasets[0]).toMatchObject({ finalized: true, files: ['x'] });
    expect(openedDataset(log, 'lab/a', 30, [])).toBe(log);
    expect(removedDataset(log, 'lab/a')).toEqual(EMPTY_LOG);
  });
});
