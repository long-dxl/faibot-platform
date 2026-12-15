---
'@faibotic/contracts': major
---

`CONTRACTS_VERSION` lên 2. Phá vỡ: C4 thêm `ArmDevice.configure()` (WP-108), `useCalibration`, `ArmCapabilities.hotIoTimeoutMs`, `lastStatus`, `readTemperatures` bắt buộc, `applyCalibration` từ chối khi còn torque và mở `Lock` trước khi ghi (WP-109); C5 thêm `useCalibration`, `getArm`, sáu phương thức record, đổi chữ ký `startRecord`/`stopRecord`, `ArmInfo.calibrated` đổi nghĩa, hai sự kiện `runtime.record`, `runtime.servo`, file `driver/record-link.ts`; C7 thêm `hal.torque_on`, `runtime.recorder_unavailable`; C9 `DatasetWriter.status()` bắt buộc, `images` sang `FrameEnvelope`, tuỳ chọn codec, cờ `resume`, ba mã `dataset.*`. Chỉ thêm: C8 `CameraTakeRequest`/`CameraTakeReply`; C11 chú thích; C12 `infra/train.ts` (xem `contracts-c12-train.md`). `PLUGIN_API_VERSION` giữ 1.
