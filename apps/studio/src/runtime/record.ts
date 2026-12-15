// SPDX-License-Identifier: Apache-2.0
// Kiểu C5 record Platform dùng: lấy thẳng từ `@faibotic/contracts` (PR hợp đồng 3, PLAN 3.8). File này chỉ giữ
// phần contracts chưa khai thành kiểu riêng.
import type { DatasetRealtimeKind } from '@faibotic/contracts';
export type { RecordDatasetRequest, RecordPhase, RecordStatus } from '@faibotic/contracts';

/**
 * `detail.kind` của `dataset.realtime` mà Platform có câu riêng (PLAN 3.7 mục 1). `encode_queue` dùng câu chung
 * của mã. Lấy từ `DatasetRealtimeKind` của contracts để thêm loại mới thì typecheck đòi câu tiếng Việt.
 */
export type RealtimeKind = Exclude<DatasetRealtimeKind, 'encode_queue'>;

/** Chú thích nơi lưu dataset (recorder.worker ghi vào OPFS của trình duyệt). */
export const STORE_NOTE = 'Dữ liệu lưu trên máy này cho tới khi bạn tải lên.';
/** Chú thích dung lượng ở màn Dataset. */
export const STORAGE_NOTE =
  'Dataset lưu trong bộ nhớ của trình duyệt trên máy này. Tải lên rồi dọn để lấy chỗ ghi tiếp.';
/** Chữ cho episode đã chốt (file đã nằm trong kho). */
export const SAVED_WORD = 'đã lưu';
/** Nhãn số episode đã chốt. */
export const SAVED_LABEL = 'Đã lưu';

/**
 * Sau lần báo `runtime.throttled` gần nhất, chờ ngần này (ms) không còn báo mới coi như nhịp đã ổn định. Runtime
 * bỏ episode khi bị giảm nhịp lúc ghi (không ghi dữ liệu lệch), nên Platform khoá nút "Ghi episode" trong lúc này
 * và nói lý do, thay vì để episode vừa mở đã bị bỏ. Runtime báo lại tối đa 1 lần/giây khi chưa ghi: ngưỡng tạm.
 */
export const THROTTLE_SETTLE_MS = 2500;

/** Còn bao lâu (ms) mới nên cho ghi; 0 khi nhịp đã ổn định hoặc chưa từng bị giảm nhịp. */
export function throttleWaitMs(throttledAt: number | null, now: number): number {
  if (throttledAt === null) return 0;
  return Math.max(0, throttledAt + THROTTLE_SETTLE_MS - now);
}
