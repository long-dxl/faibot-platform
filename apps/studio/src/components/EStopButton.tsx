// SPDX-License-Identifier: Apache-2.0
// Nút dừng khẩn: luôn hiện trên thanh trên (dính đầu trang), bấm được bằng chuột và bàn phím.
// Gọi `estop` của runtime: phiên vào `estopping`, rồi `estopped` khi mọi tay xác nhận tắt torque, hoặc
// `fault` kèm `runtime.estop_incomplete` khi chưa xác nhận được. Câu báo lấy theo trạng thái, không theo
// việc lời gọi trả về: lời gọi xong chưa có nghĩa là torque đã tắt. Các trạng thái đó do băng báo của SafetyAlerts
// đọc lên (theo trạng thái phiên, nên Shift+Esc cũng được đọc như bấm nút); vùng ghi chú ở đây chỉ báo việc băng báo
// không có (gửi lệnh lỗi), để mỗi câu chỉ được đọc một lần. Phím tắt Shift+Esc gắn ở đây và đi đúng đường của nút:
// gửi lệnh lỗi (worker chưa có, RPC lỗi hay hết giờ) thì hiện và đọc câu báo, không nuốt lỗi.
import { useCallback, useEffect, useState } from 'react';
import { studio } from '../runtime/use-studio.ts';

/** Phím tắt dừng khẩn ở mọi màn. */
const ESTOP_SHORTCUT = 'Shift+Escape';

export function EStopButton() {
  const [failed, setFailed] = useState(false);
  const press = useCallback(() => {
    setFailed(false);
    // `studio()` hay `call` ném đồng bộ (chưa có client) cũng thành lời hứa bị từ chối, cùng một đường báo.
    Promise.resolve()
      .then(() => studio().call('estop', undefined))
      .catch(() => setFailed(true));
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && e.shiftKey) {
        e.preventDefault();
        press();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [press]);
  const note = failed ? 'Không gửi được lệnh dừng khẩn. Ngắt nguồn tay máy nếu nó còn chạy.' : '';
  return (
    <div className="estop">
      <button
        type="button"
        className="btn btn-estop"
        aria-describedby="estop-note"
        aria-keyshortcuts={ESTOP_SHORTCUT}
        onClick={press}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path d="M8 2h8l6 6v8l-6 6H8l-6-6V8l6-6Z" />
          <path d="M8 12h8" />
        </svg>
        Dừng khẩn
      </button>
      {/* Lỗi gửi lệnh là việc an toàn: hiện cho người nhìn và đọc ngay (alert), không chỉ cho trình đọc màn hình. */}
      <p id="estop-note" className={failed ? 'estop-failed' : 'sr-only'} role="alert">
        {note}
      </p>
    </div>
  );
}
