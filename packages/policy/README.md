# @faibotic/policy

`PolicyRuntime` theo C11 (`packages/contracts/src/data/policy.ts`).

- `FakePolicyRuntime`: phát lại quỹ đạo có seed quanh vị trí đầu episode, cùng seed cùng chuỗi action; có biên khớp, độ trễ giả lập. Dùng cho e2e rollout, T5.2 và màn Chạy trước khi có model thật.
- `OnnxPolicyRuntime`: lõi chạy ACT đã xuất ONNX (kiểm chữ ký, ảnh RGB8 HWC → float32 CHW, output → `ActionChunk`). Phiên ONNX do `OrtBackend` tạo; `ortWebBackend(ort, { executionProviders })` dùng ONNX Runtime Web 1.31.1 (MIT). Tải, cache và WebGPU (WP-503):
  - `@faibotic/policy/hub-model` (main, không nhập ORT): `downloadModelToCache` tải `model.policy.json` rồi `model.onnx` theo mã commit (40 hex) bằng `fetch` của `HubAuth`, ghi luồng vào Cache Storage (`faibotic-policy:<repo>@<commit>`), báo tiến độ, giữ một model, xoá bản cũ. Token không rời main.
  - `policy.worker` (`@faibotic/policy/policy.worker`): main gửi một đầu `MessageChannel` bằng `{ type: POLICY_WORKER_PORT }` kèm transfer, đầu kia giao control.worker. Worker mở model từ cache (`cachedModelSource`; chưa có thì `policy.load_failed`, `reason: not_cached`), không gọi mạng tới Hub; dò adapter, nạp ORT lười (`onnxruntime-web/webgpu`, bản này chạy cả EP `wasm`; một luồng vì trang không bật COOP/COEP), khởi động rồi tự đo 20 lần. Chọn EP theo ADR 0013: adapter thật thì thử `webgpu` trước; không có adapter, adapter phần mềm (SwiftShader, llvmpipe…), mở phiên WebGPU lỗi hoặc tự đo không đạt thì dùng `wasm`. Ngưỡng theo chu kỳ cụm: p95 ≤ `min(chunkSize / fps × 0,5, 1000 ms − 200 ms)` (`chunkCycleThresholdMs`; ACT 100 bước ở 30 Hz: 800 ms). wasm cũng không đạt thì `policy.webgpu_unavailable` (`too_slow`, `ep: 'wasm'`). EP đã chọn đi trong `selfTest.executionProvider` (và `fallbackReason`).
  - `@faibotic/policy/link` (control.worker, không nhập ORT): `PolicyLinkRuntime` cài C11 qua cổng `data/policy-link.ts`; `signal` huỷ thì gửi `cancel`, quá hạn là `policy.timeout`.
- `@faibotic/policy/testing`: `describePolicyRuntimeContract` (test hợp đồng dùng chung cho mọi cài đặt, kể cả `RemotePolicyRuntime`) và `makeObservation`.

T5.1 (phần độ lệch): `tools/export-onnx/run.sh -k t5_1` chạy `test/t51-cli.ts` (đường `OnnxPolicyRuntime` + ORT Web EP wasm trong Node) trên 100 quan sát ghi sẵn và so với LeRobot; phần thời gian WebGPU chỉ đo trên Mac.

Trần byte của `model.onnx`: `MAX_MODEL_BYTES` (200 MB, ngưỡng tạm), kiểm theo `content-length` trước khi tải và đếm byte trong lúc tải; vượt thì `policy.load_failed` (`reason: too_large`), không lưu. Trước khi tải model, hỏi `size` và `lfs.oid` của `model.onnx` theo commit bằng `POST /api/models/<repo>/paths-info/<commit>` (thân `{ "paths": ["model.onnx"] }`; `GET` trả 404; thử 22/11 trên repo công khai: CORS cho phép `POST` với `content-type`, `authorization`). `size` vượt trần thì từ chối trước khi tải; số byte tải về khác `size` thì `policy.load_failed` (`reason: size_mismatch`), không lưu. Hỏi lỗi hoặc commit không có model: `policy.load_failed` (HTTP `status`, hoặc `reason: no_size`). `lfs.oid` lưu trong header của bản cache để kiểm băm sau; chưa băm (hoãn, PLAN 3.12 mục 3).

Bên gọi resize ảnh về đúng cỡ trong `PolicySpec.cameras`; policy chỉ kiểm cỡ.

```sh
pnpm vitest run --project @faibotic/policy
pnpm lint
```
