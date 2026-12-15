// SPDX-License-Identifier: Apache-2.0
// Dung lượng kho trình duyệt (OPFS) dùng chung cho màn Ghi dữ liệu và màn Dataset.
import type { StorageStatus } from '@faibotic/contracts';
import { ErrorBanner } from '../components/ErrorBanner.tsx';
import { fmt } from '../i18n/ui.vi.ts';

/** Dưới mức này: nhắc dọn (`dataset.storage_low`). */
export const LOW_BYTES = 2 * 1024 ** 3;
/** Dưới mức này: dừng ghi (`dataset.storage_full`), cùng ngưỡng runtime dùng để từ chối episode mới. */
export const FULL_BYTES = 500 * 1024 ** 2;

/** Byte → chữ kiểu Việt (KB, MB, GB; dấu phẩy thập phân). */
export function formatBytes(n: number): string {
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'] as const;
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${fmt(v, v >= 100 ? 0 : 1)} ${units[i]}`;
}

/** Số byte còn trống; `null` khi chưa biết. */
export function freeBytes(s: StorageStatus | null): number | null {
  return s === null ? null : Math.max(0, s.quotaBytes - s.usageBytes);
}

/** Cảnh báo sắp hết hoặc đã hết chỗ lưu trên máy. */
export function StorageWarning({ storage }: { readonly storage: StorageStatus | null }) {
  const free = freeBytes(storage);
  if (free === null || free >= LOW_BYTES) return null;
  return (
    <ErrorBanner
      code={free < FULL_BYTES ? 'dataset.storage_full' : 'dataset.storage_low'}
      detail={`còn ${formatBytes(free)}`}
      testId="storage-warning"
    />
  );
}

/**
 * Trình duyệt từ chối giữ dữ liệu lâu dài (`navigator.storage.persist()` trả `false`): chỉ cảnh báo, vẫn ghi được.
 */
export function PersistWarning({
  persist,
}: {
  readonly persist: 'granted' | 'denied' | 'unsupported' | null;
}) {
  if (persist !== 'denied') return null;
  return (
    <p className="hint hint-warn" role="status" data-testid="persist-denied">
      Trình duyệt chưa cho giữ dữ liệu lâu dài: khi máy thiếu chỗ, trình duyệt có thể tự xoá dataset
      chưa tải lên. Vẫn ghi được bình thường; nên tải dataset lên Hugging Face sớm.
    </p>
  );
}
