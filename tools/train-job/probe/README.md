# probe: job thử rẻ trên HF Jobs

Một job `cpu-basic` duy nhất, `timeoutSeconds` 600, trả lời bốn câu:

1. Token OAuth (scope `jobs`) có tạo được job từ trình duyệt không.
2. Job có nhận token qua `secrets` và ghi được file vào repo thử không (`write_file.py`).
3. Ba đường giao kịch bản: (a) lệnh inline (`write_file.py` nằm trong `command`); (b) tải file ghim revision; (c) mount repo thử bằng `volumes` (chỉ-đọc, ghim cùng revision).
4. WebSocket qua proxy: cổng 8000 mở bằng `expose` (proxy đòi token trong header, trình duyệt không gắn được: ghi lại bị từ chối thế nào) và cổng 8001 mở bằng `expose_public` (không cần token). Echo chỉ nhận đường `/ws/<nonce>` (sai đường dẫn: HTTP 404, không mở WebSocket) và thông điệp đầu `hello-<nonce>` (sai: đóng với mã 1008), giống cách bridge xác thực ở thông điệp đầu.

Trang thử:

1. Sinh `nonce` (32 ký tự hex từ `crypto.getRandomValues`).
2. Upload `probe/echo_ws.py` lên repo thử, lấy mã commit làm `scriptRevision`; truyền `repoPrivate` đúng với repo (riêng tư thì đường b tải kèm token, công khai thì không).
3. Gọi `buildProbeJob()` trong `job-spec.ts` rồi `POST https://huggingface.co/api/jobs/<namespace>`. Người dùng tự bấm trong trình duyệt của mình; mã thử không in token.
4. Khi job chạy: nối `probeWsUrl(jobId, 8000, nonce)` và `probeWsUrl(jobId, 8001, nonce)`, gửi `hello-<nonce>`, chờ `ready`, gửi 100 thông điệp, ghi trễ p50/p95.

Sau buổi thử: kiểm không còn job đang chạy (huỷ bằng `jobCancelUrl`), xoá repo thử.

Kiểm tại máy, không tạo job:

```sh
pnpm vitest run --project train-job
```
