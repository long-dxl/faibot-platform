// SPDX-License-Identifier: Apache-2.0
// Câu tiếng Việt về khôi phục dataset (PLAN 3.13), dùng chung cho màn Dataset và màn Ghi dữ liệu.
import type { DatasetRecovery } from '@faibotic/contracts';
import type { RecoveryPreview } from './disk.ts';

/** Câu nêu điều khôi phục sẽ làm, trước khi người dùng xác nhận. */
export function recoveryText(p: RecoveryPreview): string {
  if (p.unknownLayout === true)
    return 'Thư mục này không phải dataset Platform đang ghi dở: có file Platform không nhận ra và chưa có episode nào được lưu xong. Khôi phục sẽ dừng và không xoá file nào.';
  const kept =
    p.kept === 0 ? 'Chưa có episode nào được lưu xong.' : `Giữ nguyên ${p.kept} episode đã lưu.`;
  const lost =
    p.lostEpisode === null
      ? 'Không episode nào bị loại; chỉ dọn file tạm còn sót.'
      : `Episode ${p.lostEpisode} (đang ghi hoặc đang lưu dở lúc trang bị đóng) sẽ bị loại và không lấy lại được.`;
  return `${kept} ${lost}`;
}

/** Câu báo kết quả sau khi khôi phục. */
export function recoveredText(r: DatasetRecovery): string {
  const lost = r.lostEpisode === null ? '' : ` Đã loại episode ${r.lostEpisode}.`;
  return `Đã khôi phục: còn ${r.episodes} episode, ${r.frames} khung.${lost}`;
}

function plan(kept: number, lost: number | null): string {
  return `${kept} episode, ${lost === null ? 'không loại episode nào' : `loại episode ${lost}`}`;
}

/**
 * Câu báo khi kết quả khôi phục khác bản xem trước (kho đổi giữa lúc xem và lúc bấm, ví dụ tab khác vừa ghi
 * hoặc vừa khôi phục); `null` khi khớp. Người dùng phải thấy kết quả thật, không chỉ điều đã được hứa.
 */
export function recoveryDiffText(p: RecoveryPreview, r: DatasetRecovery): string | null {
  if (p.unknownLayout !== true && p.kept === r.episodes && p.lostEpisode === r.lostEpisode)
    return null;
  const before =
    p.unknownLayout === true
      ? 'không khôi phục được thư mục này'
      : `giữ ${plan(p.kept, p.lostEpisode)}`;
  return `Kết quả khác bản xem trước vì dataset đã thay đổi trong lúc chờ xác nhận. Xem trước: ${before}. Thực tế: còn ${plan(r.episodes, r.lostEpisode)}.`;
}
