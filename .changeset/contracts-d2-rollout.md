---
'@faibotic/contracts': minor
---

Chỉ thêm, `CONTRACTS_VERSION` giữ 2. C5 rollout: `RuntimeRolloutApi` (`loadPolicy`, `unloadPolicy`, `getPolicy`, `startRollout`, `getRollout`) và `RuntimeRolloutEvents` (`runtime.policy`, `runtime.rollout`), tách khỏi `RuntimeApi`; không có token, URL hay tuỳ chọn an toàn trên RPC. C8: `CameraImageRequest`/`CameraImageReply` để camera.worker trả ảnh RGB8 đúng cỡ policy cần. C11: `PolicyRuntime.onConnectionChange` (tuỳ chọn) với `PolicyConnectionEvent`, mã `policy.unauthorized`; chú thích ảnh gửi bridge mặc định PNG.
