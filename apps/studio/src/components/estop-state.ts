// SPDX-License-Identifier: Apache-2.0
// Trạng thái dừng khẩn cho panel phòng mô phỏng, cùng nguồn với chip Phiên (SessionStatus): phiên, worker, dừng khẩn
// chưa xác nhận (`estopIncomplete`) và cảnh báo ngắt nguồn mang sang (`unplugPower`). Không bao giờ báo "sẵn sàng"
// khi đang lỗi hoặc khi chưa xác nhận tắt được lực giữ.
import type { SessionState } from '../runtime/session.ts';

/** Đầu vào: các trường của store Platform mà chip Phiên cũng đọc. */
export interface EstopInput {
  readonly worker: 'loading' | 'ready' | 'failed';
  readonly session: SessionState;
  readonly incomplete: unknown;
  readonly unplug: unknown;
}

/** Mức hiển thị: `ok` sẵn sàng, `stopped` đã dừng hẳn, `bad` lỗi hoặc chưa an toàn, `pending` đang chuyển. */
export type EstopTone = 'ok' | 'pending' | 'stopped' | 'bad';

export interface EstopView {
  readonly label: string;
  readonly tone: EstopTone;
}

/** Dừng khẩn còn dở: runtime báo `estopIncomplete` hoặc còn cảnh báo ngắt nguồn mang sang. */
export function holdNotReleased(i: EstopInput): boolean {
  const carried =
    (i.session === 'idle' || i.session === 'estopped') &&
    (i.incomplete != null || i.unplug != null);
  return carried || (i.session === 'fault' && i.incomplete != null);
}

export function estopView(i: EstopInput): EstopView {
  if (i.worker === 'failed') return { label: 'bộ điều khiển lỗi', tone: 'bad' };
  if (i.worker === 'loading') return { label: 'đang khởi động', tone: 'pending' };
  if (holdNotReleased(i)) return { label: 'chưa tắt được lực giữ', tone: 'bad' };
  if (i.session === 'fault') return { label: 'lỗi', tone: 'bad' };
  if (i.session === 'estopping') return { label: 'đang dừng', tone: 'pending' };
  if (i.session === 'estopped') return { label: 'đã dừng', tone: 'stopped' };
  return { label: 'sẵn sàng', tone: 'ok' };
}
