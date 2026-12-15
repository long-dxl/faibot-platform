# @faibotic/contracts

Kiểu và hằng của các hợp đồng giao diện giữa các gói. Không có logic, không có giá trị mặc định.

- `src/infra/`: phong bì RPC giữa main thread và worker, kiểu mã lỗi, `CONTRACTS_VERSION`.
- `src/driver/`, `src/data/`, `src/ui/`: hợp đồng do từng nhóm soạn.
- Luật lint riêng: không hàm có thân, không lớp, chỉ `const`; mỗi kiểu export có chú thích một dòng.
- Bảng phương thức và bảng sự kiện RPC khai bằng `type`, không bằng `interface`: interface không có chữ ký chỉ mục nên không thoả `RpcMethodMap`/`RpcEventMap` (tsc báo TS2344). Bảng phương thức sinh từ interface API thì dùng `MethodMapOf<Api>`. Ví dụ đúng: `type RuntimeEvents = { tick: TickStats }`.
- Thay đổi phá vỡ thì tăng `CONTRACTS_VERSION`.

## Lịch sử `CONTRACTS_VERSION`

| Bản | Thay đổi phá vỡ |
|---|---|
| 0 | Bản đầu: C1–C8 (transport, feetech, calibration, hal, runtime, rpc, errors, camera). |
| 1 | C4: `ArmDevice.readCalibration` và `ArmDevice.readTorque` bắt buộc; `CalibrationProcedure.runStep(device, stepId, hooks?)` với `CalibrationStepHooks`, `RangeSample`. C5: `runtime.calibration.range` dùng `RangeSample`; `ArmInfo.torque` lấy từ lần đọc thật; HAL ghi calibration khi `finish`/`cancel`. C7: thêm `runtime.internal`, `runtime.invalid_joint_map`, `runtime.invalid_argument`; `runtime.invalid_state` chỉ còn nghĩa sai trạng thái phiên. `PLUGIN_API_VERSION` giữ 1. |
| 2 | C4: `ArmDevice.configure()` bắt buộc (WP-108, cấu hình servo như `configure()` của LeRobot 0.6.1); `ArmDevice.useCalibration(c)` bắt buộc, `ArmCapabilities.hotIoTimeoutMs` bắt buộc; `applyCalibration` ném `hal.torque_on` khi còn motor bật torque, mở `Lock` trước khi ghi, đọc lại; `readCalibration` chỉ đọc (WP-109); `ArmDevice.lastStatus` (đồng bộ, không IO) và `ArmDevice.readTemperatures` bắt buộc. C5: `RuntimeApi` thêm sáu phương thức record (`openDataset`, `startRecord`, `stopRecord`, `discardEpisode`, `finalizeDataset`, `getRecord`), `startRecord({ task })`/`stopRecord` đổi chữ ký, hai sự kiện `runtime.record`, `runtime.servo`, `RuntimeApi.useCalibration`, `RuntimeApi.getArm` bắt buộc, `ArmInfo.calibrated` đổi nghĩa thành "có calibration đang dùng"; file mới `driver/record-link.ts`. C7: thêm `hal.torque_on`, `runtime.recorder_unavailable`. C9: `DatasetWriter.status()` bắt buộc, `images` sang `FrameEnvelope`, tuỳ chọn codec, cờ `resume`, ba mã `dataset.*`. Chỉ thêm: C8 (`CameraTakeRequest`, `CameraTakeReply`), C11 (chú thích `policy.webgpu_unavailable`), C12 (`infra/train.ts`). `PLUGIN_API_VERSION` giữ 1. |

Chỉ thêm sau bản 2 (không tăng `CONTRACTS_VERSION`):

- C5 rollout: `RuntimeRolloutApi` và `RuntimeRolloutEvents` trong `driver/runtime.ts`, tách khỏi `RuntimeApi`. Control.worker phục vụ `MethodMapOf<RuntimeApi & RuntimeRolloutApi>`.
- C8: `CameraImageRequest`, `CameraImageReply`, `CameraImage` (ảnh RGB8 cho policy).
- C11: `PolicyRuntime.onConnectionChange` (tuỳ chọn), `PolicyConnectionEvent`, mã `policy.unauthorized`.
- C13: `infra/bridge.ts`, `infra/bridge-protocol.md` (giao thức policy-bridge, `BRIDGE_PROTOCOL_VERSION` 1).
- C5 rollout qua bridge: `RuntimeRemotePolicyApi.loadRemotePolicy({ url, credentials })` trong `driver/runtime.ts`, tách khỏi `RuntimeRolloutApi`; `PolicyStatus.source?`; C13 thêm kiểu `BridgeUrl` và `BRIDGE_LOCAL_HOSTS`. Khoá chia sẻ chỉ đi một chiều tới control.worker, không có trong kết quả, sự kiện hay lỗi.
- C9 v0.2: `DatasetWriter.open?` (tuỳ chọn, trả `DatasetHandle` kèm `recovery`; `begin` giữ `Promise<void>`), `DatasetHandle.recovery?`, `DatasetRecovery`, `DatasetStore.lock?`, `DatasetStoreLock`, `DatasetStorage`, `DatasetSummary`, `DatasetEpisodeInfo`; `DatasetStore.write` nguyên tử. Lý do `resume_mismatch`, `locked`, `exists` trong `detail.reason` của mã sẵn có. Bản 3 gộp: `begin` trả handle, bỏ `open`.
- C11 (ADR 0013, sửa 25/11): `PolicySelfTest.inferTimeoutMs?` (hạn suy luận `H` của rollout dùng để tính ngưỡng); hằng `POLICY_INFER_TIMEOUT_MS`, `POLICY_CHUNK_INFER_TIMEOUT_MAX_MS`, `POLICY_CHUNK_INFER_TIMEOUT_FRACTION`.
- C5 record: `RecordStatus.recovery?` (kết quả khôi phục kho lúc `openDataset`); `RecordDatasetRequest.resume` có hành vi (runtime chuyển xuống cổng ghi).

```sh
pnpm vitest run --project @faibotic/contracts
pnpm typecheck
pnpm lint
```
