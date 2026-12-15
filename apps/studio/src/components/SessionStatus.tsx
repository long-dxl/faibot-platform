// SPDX-License-Identifier: Apache-2.0
// Trạng thái phiên lấy từ control.worker qua RPC (C5).
import type { SessionState } from '../runtime/session.ts';
import { useStudio } from '../runtime/use-studio.ts';
import { holdNotReleased } from './estop-state.ts';

/** Nhãn tiếng Việt của trạng thái phiên. */
export const SESSION_LABEL: Readonly<Record<SessionState, string>> = {
  idle: 'Rảnh',
  calibrate: 'Đang calibrate',
  teleop: 'Đang teleop',
  record: 'Đang ghi',
  rollout: 'Đang chạy policy',
  estopping: 'Đang dừng',
  estopped: 'Đã dừng khẩn',
  fault: 'Có lỗi',
};

export function SessionStatus() {
  const worker = useStudio((s) => s.worker);
  const state = useStudio((s) => s.session);
  const incomplete = useStudio((s) => s.estopIncomplete);
  const unplug = useStudio((s) => s.unplugPower);
  let label: string;
  let tone: string;
  if (worker === 'loading') {
    label = 'Đang khởi động';
    tone = 'idle';
  } else if (worker === 'failed') {
    label = 'Bộ điều khiển lỗi';
    tone = 'bad';
  } else {
    // Dừng khẩn chưa xác nhận: không bao giờ hiện như đã dừng.
    // Cảnh báo ngắt nguồn mang sang (runtime mới ở `idle`, hoặc `estopped` chưa xác nhận vai được cảnh báo).
    // Cùng hàm với panel phòng mô phỏng (estop-state.ts) để hai nơi không lệch nhau.
    const input = { worker, session: state, incomplete, unplug };
    const carried =
      (state === 'idle' || state === 'estopped') && (incomplete !== null || unplug !== null);
    label = holdNotReleased(input) ? 'Chưa tắt được lực giữ' : SESSION_LABEL[state];
    tone =
      carried || state === 'fault' || state === 'estopped' || state === 'estopping'
        ? 'bad'
        : state === 'idle'
          ? 'idle'
          : 'ok';
  }
  return (
    <p className="chip" role="status" data-testid="session-status" data-state={state}>
      <span className={`dot dot-${tone}`} aria-hidden="true" />
      <span className="chip-label">Phiên:</span> {label}
    </p>
  );
}

/** Số tay đã kết nối, hiện ở thanh trên. */
export function DeviceChip() {
  const arms = useStudio((s) => s.arms);
  const list = Object.values(arms);
  const fake = list.some((a) => a.source === 'fake');
  return (
    <p className="chip" data-testid="device-chip">
      <span className={`dot ${list.length > 0 ? 'dot-ok' : 'dot-off'}`} aria-hidden="true" />
      {list.length === 0
        ? 'Chưa kết nối thiết bị'
        : `${list.length} tay đã kết nối${fake ? ' (robot ảo)' : ''}`}
    </p>
  );
}
