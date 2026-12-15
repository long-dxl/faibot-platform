// SPDX-License-Identifier: Apache-2.0
// Màn Dataset (PLAN 3.13): gộp nhật ký phiên với dataset trên máy; câu xác nhận khôi phục nêu đúng episode bị
// loại; câu tiếng Việt cho lỗi khoá, kho thiếu thông tin, thiếu file.
import type { DatasetSummary } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import { errorTextOf } from '../i18n/errors.vi.ts';
import { EMPTY_LOG, openedDataset } from '../runtime/record-log.ts';
import { recoveredText, recoveryDiffText, recoveryText } from '../dataset/recovery-text.ts';
import { datasetRows } from './DatasetScreen.tsx';

const sum = (repoId: string): DatasetSummary => ({
  repoId,
  fps: 30,
  robotType: 'so101_follower',
  totalEpisodes: 3,
  totalFrames: 90,
  codec: null,
  bytes: 10,
  needsRecovery: false,
});

describe('datasetRows', () => {
  it('hợp hai nguồn theo repoId, sắp xếp; dataset phiên trước chỉ có phần trên máy', () => {
    const log = openedDataset(EMPTY_LOG, 'lab/b', 30, []).datasets;
    const rows = datasetRows(log, [sum('lab/c'), sum('lab/b')]);
    expect(rows.map((r) => [r.repoId, r.log !== null, r.disk !== null])).toEqual([
      ['lab/b', true, true],
      ['lab/c', false, true],
    ]);
    expect(datasetRows(log, null).map((r) => r.repoId)).toEqual(['lab/b']);
  });
});

describe('câu khôi phục', () => {
  it('nêu số episode giữ và episode bị loại', () => {
    expect(recoveryText({ kept: 4, lostEpisode: 4 })).toBe(
      'Giữ nguyên 4 episode đã lưu. Episode 4 (đang ghi hoặc đang lưu dở lúc trang bị đóng) sẽ bị loại và không lấy lại được.',
    );
    expect(recoveryText({ kept: 0, lostEpisode: null })).toContain('Không episode nào bị loại');
    expect(recoveryText({ kept: 0, lostEpisode: null, unknownLayout: true })).toContain(
      'không phải dataset Platform đang ghi dở',
    );
    expect(
      recoveredText({ state: 'recovered', episodes: 4, frames: 120, lostEpisode: 4, removed: [] }),
    ).toBe('Đã khôi phục: còn 4 episode, 120 khung. Đã loại episode 4.');
  });

  it('lỗi có câu riêng; không câu nào giục xoá', () => {
    const locked = errorTextOf({ code: 'dataset.state', detail: { reason: 'locked' } });
    expect(locked.title).toContain('tab Platform khác');
    const state = errorTextOf({ code: 'dataset.state', detail: { action: 'recover' } });
    expect(state.title).toBe('Không khôi phục được dataset này');
    expect(state.hint).toContain('không xoá file nào');
    const layout = errorTextOf({ code: 'dataset.state', detail: { reason: 'unknown_layout' } });
    expect(layout.hint).toContain('không khôi phục và không xoá gì');
    const mismatch = errorTextOf({
      code: 'dataset.meta_invalid',
      detail: { reason: 'resume_mismatch' },
    });
    expect(mismatch.title).toContain('Không ghi tiếp được');
    const missing = errorTextOf({ code: 'dataset.io', detail: { reason: 'missing_files' } });
    expect(missing.title).toContain('thiếu file');
    for (const t of [locked, state, layout, missing])
      expect(t.hint).not.toMatch(/hãy xoá|nên xoá|Dọn dữ liệu/);
  });
});

describe('recoveryDiffText', () => {
  const r = { state: 'recovered', episodes: 3, frames: 9, lostEpisode: 3, removed: [] } as const;
  it('khớp bản xem trước thì không báo gì', () => {
    expect(recoveryDiffText({ kept: 3, lostEpisode: 3 }, r)).toBeNull();
  });
  it('kho đổi giữa lúc xem và lúc khôi phục: nêu cả bản xem trước và kết quả thật', () => {
    expect(recoveryDiffText({ kept: 3, lostEpisode: 3 }, { ...r, lostEpisode: null })).toBe(
      'Kết quả khác bản xem trước vì dataset đã thay đổi trong lúc chờ xác nhận. Xem trước: giữ 3 episode, loại episode 3. Thực tế: còn 3 episode, không loại episode nào.',
    );
    expect(recoveryDiffText({ kept: 2, lostEpisode: 2 }, r)).toContain(
      'Thực tế: còn 3 episode, loại episode 3.',
    );
    expect(recoveryDiffText({ kept: 0, lostEpisode: null, unknownLayout: true }, r)).toContain(
      'Xem trước: không khôi phục được thư mục này.',
    );
  });
});
