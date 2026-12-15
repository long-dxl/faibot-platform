// SPDX-License-Identifier: Apache-2.0
// Lời báo của Platform bản dùng thử: đầu mọi màn, ô kết nối tay máy và chỗ tải lên Hugging Face.

/** Đầu mọi màn: bản dùng thử chạy hoàn toàn trên máy người dùng. */
export function TrialNotice() {
  return (
    <aside className="note trial-note" aria-label="Bản dùng thử" data-testid="trial-notice">
      <p>
        <strong>Bản dùng thử.</strong> Platform chạy hoàn toàn trên máy bạn, với robot ảo. Không
        đăng nhập, không gửi dữ liệu ra ngoài: calibration, dataset và model nằm trong bộ nhớ của
        trình duyệt này.
      </p>
    </aside>
  );
}

/** Ô kết nối tay máy: bản dùng thử chỉ có robot ảo. */
export function TrialVirtualOnly() {
  return (
    <p className="muted" data-testid="trial-virtual-only">
      Bản dùng thử chỉ chạy robot ảo. Nối tay thật cần bản Platform cài cho lab.
    </p>
  );
}

/** Thay khối tải lên Hugging Face ở màn Dataset. */
export function TrialUploadOff() {
  return (
    <div className="card" role="group" aria-label="Tải lên Hugging Face" data-testid="upload-off">
      <h3>Tải lên Hugging Face</h3>
      <p className="hint">
        Bản dùng thử không tải dữ liệu lên Hugging Face. Dataset nằm trong bộ nhớ của trình duyệt
        (OPFS) theo đúng bố cục LeRobot v3.0, và mất khi xoá dữ liệu trang.
      </p>
    </div>
  );
}
