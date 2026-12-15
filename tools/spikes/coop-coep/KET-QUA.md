# Kết quả bài thử COOP/COEP (T0.12)

Kết luận: **giữ "không bật COOP/COEP".** Cả 5 mục chạy đúng trên trang có CSP và `Permissions-Policy` của Studio, không có COOP/COEP, không có vi phạm CSP ở trang lẫn worker. Không mục nào cần `SharedArrayBuffer`.

Chạy lại ngày 21/11/2026 với header thật của Studio · Chrome 157.0.8103.79 chế độ `--headless=new`, máy dev macOS 15.3 Apple Silicon (WebGPU qua Metal 3) · `vite build` + `vite preview` tại `http://localhost:5180` · header lấy từ `tooling/security-headers.json` qua `securityHeaders()` của `tooling/vite-security-headers.ts`, đã kiểm bằng `curl -I`:

- `Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' https://huggingface.co https://*.hf.co wss:; img-src 'self' blob: data:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`
- `Permissions-Policy: serial=(self), camera=(self), usb=()`
- `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`
- Không có `Cross-Origin-Opener-Policy`, `Cross-Origin-Embedder-Policy`.

| # | Thử | Kết quả | Số đo |
|---|---|---|---|
| 1 | `self.crossOriginIsolated` | **Đạt**: `false`; `SharedArrayBuffer` không có trên trang | — |
| 2 | ONNX Runtime Web 1.31.1, EP wasm, `numThreads = 1`, `proxy = false`, wasm tự host, trong worker của trang, model tí hon 3 nút (MatMul, Add, Relu; 233 B) | **Đạt**: kết quả khớp tính tay, lệch 1,1e-8; 0 vi phạm CSP | Tạo phiên 249 ms (gồm tải và biên dịch wasm 14,8 MB từ localhost), chạy 4,8 ms |
| 3 | Như 2 với EP WebGPU | **Đạt** trên Apple Silicon / Metal 3: kết quả trùng mục 2 | Tạo phiên 421 ms, lần chạy đầu 34,6 ms. CI Linux chưa thử: runner Ubuntu thường không có GPU, nên test WebGPU để chạy tay trên máy có GPU |
| 4 | parquet-wasm 0.9.0: ghi rồi đọc lại bảng 1.000 dòng trong worker (cột `index`, `episode_index` int64, `timestamp` float32, `observation.state` fixed_size_list<float32>[6]; snappy) | **Đạt**: mọi giá trị đọc lại khớp; file do trình duyệt ghi mở được bằng pyarrow 26.0.0, đúng schema, nén SNAPPY | Init 20 ms, ghi 13,5 ms, đọc 8,9 ms, file 22.492 B |
| 5 | Mediabunny 1.66.2: `VideoEncoder` H.264 (`avc1.42001f`), ép keyframe mỗi 2 khung, mux 30 khung 320×240 thành mp4 trong worker | **Đạt**: `ffprobe` đọc h264 Baseline, `yuv420p`, 30/1 fps, 30 khung, 1,0 s; PyAV 15.1.0 giải mã đủ 30 khung, 15 keyframe, bước timestamp 1/30 s | Mã hoá + mux 165 ms (Chrome headless dùng OpenH264 phần mềm), file 31.060 B |
| 6 | Kích thước tải sau build (thô / gzip -9 / brotli 11) | Bảng dưới | — |

Bảng 6. Kích thước từng phần sau `vite build` (byte):

| Phần | Thô | gzip | brotli |
|---|---|---|---|
| ORT wasm, bản WebGPU (`ort-wasm-simd-threaded.asyncify.wasm`) | 28.747.738 | 7.101.248 | 4.315.487 |
| ORT wasm, bản chỉ CPU (`ort-wasm-simd-threaded.wasm`) | 14.848.852 | 3.792.479 | 2.449.236 |
| JS của ORT, bản WebGPU (worker) | 123.566 | 39.977 | 34.491 |
| JS của ORT, bản CPU (worker) | 77.652 | 25.495 | 22.492 |
| parquet-wasm (`parquet_wasm_bg.wasm`) | 5.254.537 | 1.659.803 | 1.210.892 |
| JS parquet-wasm + flechette (worker) | 83.809 | 24.542 | 21.813 |
| Mediabunny (worker mp4) | 134.217 | 34.680 | 30.476 |

Nhận xét cho kiến trúc:
- Trang Studio không cần tải các file trên lúc mở: mỗi thư viện nằm trong worker riêng, tải khi dùng. Ngân sách 2 MB nén của bundle ban đầu không bị ảnh hưởng nếu giữ cách tách này.
- Chỉ nên tải một bản wasm của ORT: bản WebGPU (asyncify) đủ cho cả EP WebGPU lẫn wasm; bản CPU nhỏ hơn một nửa, chỉ dùng khi máy không có WebGPU. Nén brotli ở host là đáng kể (28,7 MB còn 4,3 MB).
- Bước 4 cần một thư viện tạo/đọc Arrow IPC; bài thử dùng `@uwdata/flechette` 2.8.1 (BSD-3-Clause, 1,2 MB unpacked), nhẹ hơn `apache-arrow` (5,8 MB). Chọn thư viện nào cho writer dataset là việc của GĐ3.

Cách chạy lại (cần Chrome; không cần mạng ngoài):

```sh
pnpm --filter @faibotic/spike-coop-coep build     # dist/_out/sizes.json
pnpm --filter @faibotic/spike-coop-coep preview   # mở http://localhost:5180, chờ dòng "Xong"
# kết quả: dist/_out/{result.json, spike.mp4, spike.parquet}
```

## Câu chữ đề xuất cho ADR 0008 mục 9

> **Không bật cross-origin isolation (COOP/COEP).** Bài thử GĐ0 (21/11/2026, Chrome 157, CSP chặt của Studio, không COOP/COEP) cho thấy: ONNX Runtime Web 1.31.1 chạy đúng với EP WebGPU và EP wasm một luồng trong worker của Studio, wasm tự host; parquet-wasm 0.9.0 ghi/đọc parquet trong worker; WebCodecs H.264 + Mediabunny 1.66.2 tạo mp4 mà PyAV đọc đúng. Không mục nào cần `SharedArrayBuffer`. Chỉ xem lại khi cần wasm đa luồng (ví dụ ACT trên máy không có WebGPU chạy quá chậm); khi đó dùng `COEP: credentialless` và OAuth kiểu redirect.
