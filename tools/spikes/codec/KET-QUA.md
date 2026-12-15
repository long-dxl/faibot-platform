# Kết quả bài thử codec/mux (WP-301, T3.0)

Chạy 21/11/2026 trên máy dev macOS 15.3 Apple Silicon · Chrome 157 `--headless=new` · máy đang chạy song song việc khác (load average 15–20), nên số đo thời gian thực là cận xấu · Mediabunny 1.66.2 · 2 camera 640×480 30 fps chạy song song (mỗi camera một worker), 10 giây (300 khung) mỗi camera, `encode(frame, { keyFrame: i % 2 === 0 })`, `latencyMode: 'realtime'`, `bitrateMode: 'variable'` · nội dung giả: gradient trôi, 4 khối chuyển động, nhiễu hạt (gần ảnh camera hơn hình phẳng nhưng vẫn là xấp xỉ) · kiểm bằng `video_gate.py` với PyAV 15.1.0 và torchcodec 0.11.1 trong venv LeRobot 0.6.1.

## Kết luận

**Giữ H.264 làm mặc định** (ADR 0008 mục 6 không đổi; Ubuntu 4 nhân không GPU cũng đạt, xem mục Ubuntu), cấu hình `hardwareAcceleration: 'no-preference'`. AV1 là tuỳ chọn khi `isConfigSupported` đạt. Cả hai codec qua đủ cổng T3.0 trên máy dev macOS. Không dùng `'prefer-hardware'`.

## Ma trận máy dev macOS (Ubuntu ở mục sau; Windows chưa đo)

Số đo lần chạy thứ hai (lần một cho kết quả cùng chiều; khác biệt ghi ở dưới). Độ trễ: từ lúc gọi `encode` tới lúc nhận chunk. Bitrate: kích thước file / 10 s, trung bình hai camera.

| Cấu hình | Codec WebCodecs | Hỗ trợ | Trễ p50 / p95 / max (ms) | Hàng đợi lớn nhất | Giữ thời gian thực | Bitrate thật | Cổng T3.0 |
|---|---|---|---|---|---|---|---|
| H.264, `no-preference` (VideoToolbox) | `avc1.640028` | có | 5,6 / 7,1 / 35 | 1 | **có** | 4,78 Mbps | **đạt** |
| H.264, `prefer-software` (OpenH264) | `avc1.640028` | có | 23 / 232 / 415 | 15 | sát ngưỡng (lần một: p95 700 ms, hàng đợi 28, 9 khung trễ hạn) | 5,11 Mbps | đạt |
| H.264, `prefer-hardware` | `avc1.640028` | có | 13.488 / 17.320 / 17.690 | 300 | **không**: chunk chỉ ra khi `flush` | 4,78 Mbps | đạt (file đúng, nhưng không dùng được khi ghi) |
| AV1, `no-preference` | `av01.0.04M.08` | có (phần mềm) | 8,0 / 13,5 / 39 | 1 | có | 3,89 Mbps | **đạt** |
| AV1, `prefer-software` | `av01.0.04M.08` | có | 7,8 / 12,4 / 50 | 1 | có | 3,89 Mbps | đạt |
| AV1, `prefer-hardware` | `av01.0.04M.08` | **không** (chip của máy dev này không có bộ mã hoá AV1 phần cứng) | – | – | – | – | – |
| Windows | | chưa đo (không có máy) | | | | | |

Cổng T3.0 cho mọi file đạt: PyAV và torchcodec đều giải mã đủ 300/300 khung; timestamp khung i đúng i/30 (lệch 0); keyframe đúng 150/300 ở các khung chẵn; `decode_video_frames` của LeRobot lấy được mọi khung theo `i/fps` với dung sai 1e-4 s bằng cả hai backend; `get_video_info` trả đủ `video.height/width/codec/pix_fmt/fps/channels` (`h264` hoặc `av1`, `yuv420p`, 30).

## Ubuntu 4 nhân, không GPU, mã hoá phần mềm (WP-303a, 21/11/2026)

Máy ảo Linux (Ubuntu 24.04.5) 4 nhân, không GPU, máy rảnh; gọi là máy ảo A. Chromium của Playwright 1.65.1 (bản 1255, Chrome 159) `--headless=new --no-sandbox`. FFmpeg 6.1.1; PyAV 15.1.0, torchcodec 0.11.1+cpu, lerobot 0.6.1 trong một venv riêng. Cùng nội dung giả, 10 giây mỗi camera, như trên. Đây là ca xấu nhất cho máy lab không có bộ mã hoá phần cứng.

| Cấu hình | Hỗ trợ | Trễ p50 / p95 / max (ms) | Hàng đợi lớn nhất | Giữ thời gian thực | Bitrate thật (cam0 / cam1) | Cổng T3.0 |
|---|---|---|---|---|---|---|
| H.264, `no-preference` | có (phần mềm) | 6,2–6,6 / 7,8–7,9 / 12,5 | 1 | **có**, 0 khung trễ hạn | 5,46 / 4,83 Mbps | **đạt** |
| H.264, `prefer-software` | có | 6,7 / 8,3–8,4 / 12,9 | 1 | có, 0 khung trễ | 5,46 / 4,83 Mbps | đạt |
| H.264, `prefer-hardware` | **không** | – | – | – | – | – |
| AV1, `no-preference` | có (phần mềm) | 7,7–8,2 / 10,9–11,2 / 13,6 | 1 | có, 0 khung trễ | 3,53 / 3,53 Mbps | **đạt** |
| AV1, `prefer-software` | có | 8,0–8,3 / 10,8–11,1 / 14,5 | 1 | có, 0 khung trễ | 3,53 / 3,53 Mbps | đạt |
| AV1, `prefer-hardware` | **không** | – | – | – | – | – |

Cổng T3.0 cho mọi file đạt như trên máy dev macOS: 300/300 khung bằng PyAV và torchcodec, timestamp lệch 0, keyframe 150/300, `decode_video_frames` đạt cả hai backend. `no-preference` trên máy không GPU rơi về đúng bộ mã hoá phần mềm (file H.264 `no-preference` và `prefer-software` cùng bitrate).

**Khác máy dev macOS:** H.264 của Chromium trên Linux ra luồng dải màu đầy đủ; `get_video_info` (PyAV) báo `video.pix_fmt = yuvj420p` thay vì `yuv420p`. AV1 vẫn `yuv420p`. Writer lấy `fullRange` từ `decoderConfig.colorSpace` của chunk đầu và ghi `pix_fmt` theo đó (commit `954b64d`). Trên 4 nhân rảnh, H.264 phần mềm nhanh hơn nhiều so với số đo máy dev macOS đang tải nặng ở trên (p95 8 ms so với 232 ms), nên số đo máy dev macOS là cận xấu do tải, không do codec.

### T3.1 và RAM: writer v3 thật (`run-t31.sh`)

Cùng nội dung giả, 2 camera 640×480, 30 Hz, khung đưa thẳng vào `createV3Writer` + `webCodecsVideo()` trong một worker; 10 episode dài 60/67/74 khung (663 khung); kiểm bằng `test_dataset_v3_video.py` (LeRobotDataset 0.6.1, PyAV và torchcodec).

| Máy, tải | Cấu hình | Test | Khung trễ hạn | Hàng đợi lớn nhất | `addFrame` p95 | `endEpisode` max | Mbps mỗi camera | RSS đỉnh Chrome |
|---|---|---|---|---|---|---|---|---|
| Máy ảo A, rảnh | H.264 `variable` 2 Mbps | **4/4 đạt** (2 lần) | 0–1 | 2–4 | 0,2–6,3 ms | 45–85 ms | 5,25–5,31 | 1,51–1,52 GB |
| Máy ảo A, rảnh | AV1 `variable` 1 Mbps | **4/4 đạt** | 2 | 4 | 2,9 ms | 87 ms | 3,46 | 1,51 GB |
| Máy ảo B (Linux 4 nhân không GPU, dùng chung), load 7–8 | AV1 `variable` 1 Mbps | **4/4 đạt** | 251/663 | 28 | 2,8 ms | 660 ms | 3,46 | 1,54 GB |
| Máy ảo B, load 7–8 | H.264 `quantizer` (QP 28) | `begin` trả `dataset.codec_unsupported` | – | – | – | – | – | – |

- `pix_fmt` trong `info.json`: H.264 `yuvj420p`, AV1 `yuv420p`, trùng `get_video_info`.
- **`bitrateMode: 'quantizer'` với H.264 không được hỗ trợ** trên Chromium 159 Linux (`isConfigSupported` sai); writer từ chối ngay ở `begin`, đúng thiết kế. Chưa thử trên máy dev macOS. Giữ `variable` làm mặc định; `quantizer` chỉ là tuỳ chọn.
- Trên máy ảo B đang tải nặng, AV1 trễ hạn 251 khung và hàng đợi lên 28, gần trần mặc định 30 (`maxEncodeQueue = fps`) nhưng chưa chạm; dữ liệu vẫn đúng vì timestamp lấy theo chỉ số khung. Đây là dấu hiệu máy lab yếu và bận cần `dataset.realtime` thật.

**RAM episode 5 phút × 2 camera** (máy ảo B, load khoảng 4, H.264, `save=0`): 9.000 khung, 0 khung trễ hạn, hàng đợi lớn nhất 5, `addFrame` p95 8,8 ms. Byte mp4 writer giữ trong RAM tới khi chốt: **393 MB** (5,24 Mbps mỗi camera). `endEpisode` mất 1,02 s. RSS đỉnh Chrome 1,78 GB, so với 1,51 GB ở episode 2 giây. Khớp ước 360 MB ở C9 v0.1; đề xuất cho C9 v0.2 (WP-305b): thêm đường ghi nối tiếp cho `DatasetStore` (`StreamTarget` của Mediabunny ghi thẳng vào `createSyncAccessHandle`), vì 2 camera × 10 phút sẽ giữ khoảng 0,8 GB.

## Số đo khác

- **Bitrate đích bị vượt** với `g=2`: đặt 2 Mbps (H.264) ra 4,8 Mbps; đặt 1 Mbps (AV1) ra 3,9 Mbps. Một nửa số khung là keyframe nên bộ mã hoá không giữ được đích. AV1 nhỏ hơn H.264 khoảng 19% trên cùng nội dung.
- **Ước dung lượng cho bảng hồ sơ demo** (theo nội dung giả có nhiễu, là cận trên; ảnh camera thật cần đo lại ở WP-303): H.264 2 camera ≈ 9,6 Mbps ≈ 72 MB/phút ≈ 4,3 GB/giờ; AV1 ≈ 58 MB/phút. Dataset LeRobot mã hoá AV1 `crf=30` bằng PyAV sẽ nhỏ hơn nhiều; chuyển mã khi gộp vẫn là việc của công cụ PyAV.
- **Bundle Mediabunny** sau tree-shake (chỉ `Output`, `Mp4OutputFormat`, `BufferTarget`, `EncodedVideoPacketSource`, `EncodedPacket`), cả worker mã hoá: 135.384 B thô, 35.154 B gzip -9, 30.919 B brotli 11 (`sizes.json`). Gói npm 12 MB unpacked, MPL-2.0, dùng nguyên gói.
- `prefer-hardware` của H.264 cho file trùng từng byte với `no-preference` (cùng VideoToolbox) nhưng chunk bị giữ tới `flush`; lý do chưa rõ [chưa kiểm: hành vi của Chrome headless]. Studio không đặt `prefer-hardware`.

## Giới hạn

- Máy dev macOS Apple Silicon và máy ảo Linux (Ubuntu), đều Chrome/Chromium headless; chưa đo Chrome có cửa sổ, Windows. Khi có máy: `sh tools/spikes/codec/run.sh` trên máy đó.
- Chưa đo CPU, nhiệt; máy đang tải nặng bởi việc khác nên H.264 phần mềm trông xấu hơn thực tế.
- Nội dung giả; bitrate với camera thật đo lại ở WP-303.

## Đề xuất cho ADR 0008 mục 6

Không đổi mặc định. Thêm hai câu: "Cấu hình `VideoEncoder` dùng `hardwareAcceleration: 'no-preference'`, không dùng `'prefer-hardware'` (bài thử WP-301: chunk H.264 bị giữ tới `flush` trên Chrome 157 macOS). Với `g=2`, bitrate thật khoảng 4,8 Mbps mỗi camera 640×480 (H.264) và 3,9 Mbps (AV1) trên nội dung có nhiễu; bitrate đích không giữ được."
