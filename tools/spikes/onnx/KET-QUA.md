# Kết quả bài thử ONNX ACT (T5.0)

Ngày 21/11/2026. Máy dev macOS Apple Silicon 8 nhân; Chrome 157 `--headless=new`, WebGPU qua Metal. Lúc đo máy đang chạy song song nhiều việc khác (load average 27–28), nên số đo thời gian là cận trên, chưa phải số của máy rảnh.

Kết luận: **chạy ACT trong trình duyệt bằng ONNX fp32 trên EP WebGPU**; độ lệch đạt, thời gian sát ngưỡng (p95 101,3 ms so với ngưỡng 100 ms) nên phải đo lại khi máy rảnh trước khi chốt. **fp16 không đạt** ngưỡng lệch. **EP wasm một luồng không dùng được** cho ACT (p95 khoảng 3 s). Policy-bridge giữ vai trò dự phòng cho máy không có WebGPU.

## Đầu vào

- Checkpoint ACT công khai đã có sẵn trong cache Hugging Face của máy (không tải thêm): `samarth-shukla6/act-svla-so101-pickplace`, revision `c903979a…`, SO-101 6 khớp, hai camera `up`, `side` 480x640, `chunk_size` 100, `n_action_steps` 100, ResNet18, chuẩn hoá MEAN_STD. Định dạng processor của LeRobot 0.6.x.
- LeRobot 0.6.1, torch 2.11.0 trong venv LeRobot có sẵn. `onnx` 1.23.2, `onnxruntime` 1.32.0 và `onnxconverter-common` 1.16.0 cài vào thư mục tạm qua `PYTHONPATH` (không đổi venv đó, không tạo venv mới), 114 MB.
- 100 quan sát tổng hợp có seed: state quanh phân bố của dataset (mean ± std), ảnh nhiễu mịn RGB8 → [0, 1].

## Cách làm

`export_act.py`:
1. Trọng tài: đường LeRobot nguyên bản trên CPU, fp32: `make_pre_post_processors(pretrained_path=…)` → `ACTPolicy.predict_action_chunk` → postprocessor.
2. Đồ thị xuất: chuẩn hoá vào (thống kê của chính checkpoint, `eps` 1e-8 như `NormalizerProcessorStep`) → đường suy luận ACT → bỏ chuẩn hoá action. Opset 17, exporter TorchScript (`dynamo=False`).
3. fp16: đổi đồ thị fp32 bằng `onnxconverter-common`, giữ vào/ra float32.
4. So từng phần tử của cụm 100 x 6 với trọng tài; lấy lệch tuyệt đối lớn nhất.

`run-browser.sh` + `src/bench.worker.ts`: `vite build` + `vite preview` với header bảo mật của Studio (không COOP/COEP), ORT Web 1.31.1 trong worker, `numThreads = 1`, wasm tự host; 20 quan sát mẫu do bước trên ghi, chạy 3 lần khởi động rồi 100 lần đo (wasm: 20 lần).

## Số đo

| Biến thể | Nơi chạy | File | Lệch tối đa (đơn vị LeRobot) | p50 | p95 | Ngưỡng ROADMAP | Kết quả |
|---|---|---|---|---|---|---|---|
| fp32 | ORT CPU Python, 4 luồng | 137,5 MB | 5,34e-5 | 663 ms | 5.051 ms | lệch ≤ 1e-4 | **Đạt** lệch |
| fp16 | ORT CPU Python, 4 luồng | 68,8 MB | 5,48e-2 | 371 ms | 690 ms | lệch ≤ 1e-2 (tạm) | Không đạt |
| fp32 | Chrome, EP WebGPU, worker | 137,5 MB | 4,96e-5 | 97,3 ms | **101,3 ms** (max 109,6) | lệch ≤ 1e-4; p95 ≤ 100 ms | Lệch đạt; thời gian sát ngưỡng, đo lại |
| fp16 | Chrome, EP WebGPU, worker | 68,8 MB | 7,54e-1 | 73,2 ms | 75,7 ms | lệch ≤ 1e-2 (tạm) | Không đạt |
| fp32 | Chrome, EP wasm 1 luồng, worker | 138,1 MB | 5,34e-5 | 2.100 ms | 3.095 ms | p95 ≤ 100 ms | Không đạt |

Thời gian khác trong Chrome (WebGPU fp32): tải 137,5 MB từ localhost 5,4 s, tạo phiên 1,3 s, lần chạy đầu 972 ms. Trọng tài PyTorch CPU: p50 690 ms. Bộ nhớ đỉnh của bước Python: 2,3 GB.

Lệch đo bằng đơn vị LeRobot của action (độ với khớp, phần trăm với gripper). Lệch fp16 trên WebGPU (0,75) lớn hơn trên CPU (0,055) vì EP WebGPU tính cả phần tích luỹ ở fp16.

## Phát hiện cần ghi lại

1. **Đồ thị gốc của ACT không chạy được trên EP WebGPU.** `ACT.forward` tách đặc trưng ảnh thành từng vị trí (`list(cam_features)`, 300 vị trí mỗi camera) rồi `torch.stack`; ONNX thành một nút ghép khoảng 600 input. ORT Web báo `Too many storage buffers in shader. Current: 11, Max is 10`. Cách sửa trong `export_act.py`: viết lại đúng đường suy luận (eval, không VAE) nhưng ghép cả khối bằng `torch.cat`. Toán giữ nguyên: lệch so với LeRobot vẫn 5e-5. Đây là việc của `tools/export-onnx` (WP-502), không sửa LeRobot.
2. **`onnxconverter-common` 1.16 làm hỏng nút Cast sẵn có** khi đổi fp16 (ORT báo sai kiểu ra của `/model/Cast_1`); phải loại các nút Cast khỏi danh sách đổi.
3. Exporter TorchScript cần gói `onnx`; exporter dynamo cần `onnxscript`. Job train (C15) phải cài `onnx` cùng bản ghim.
4. File fp32 137,5 MB: vượt mức "giữ tối đa một model ACT trong cache" chưa có số; tải lần đầu qua mạng thật lâu hơn nhiều so với 5,4 s localhost. WP-503 cần hiện tiến độ tải.

## Đề xuất

- Chọn **fp32 + WebGPU** cho ACT trong trình duyệt. Không dùng fp16 khi chưa có ADR đổi ngưỡng (ngưỡng 1e-2 đang là (tạm); lệch đo được 0,05–0,75).
- Trước khi chốt, **đo lại p95 WebGPU khi máy rảnh** (không chạy song song việc khác): `sh run-browser.sh <thư mục ra>` với `CASES=fp32:webgpu`, khoảng 1 phút. Nếu vẫn > 100 ms thì ghi ADR: hoặc nới ngưỡng thời gian (ACT trả cụm 100 bước, gọi một lần mỗi 3,3 s ở 30 Hz, nên 100 ms không chặn vòng điều khiển), hoặc dùng bridge.
- Máy không có WebGPU: dùng policy-bridge; không dùng EP wasm.
- Câu đề xuất cho ADR 0008 mục 12 (CTO viết): "Bài thử T5.0 (21/11/2026, macOS Apple Silicon, Chrome 157, máy đang tải nặng): ACT SO-101 xuất ONNX fp32 lệch 5e-5 so với LeRobot 0.6.1; trên EP WebGPU p50 97 ms, p95 101 ms; fp16 lệch tới 0,75 nên không dùng; EP wasm một luồng p95 3,1 s. Chạy ACT trong trình duyệt bằng fp32 + WebGPU; đo lại p95 trên máy rảnh trước khi chốt; máy không có WebGPU dùng policy-bridge."

## Chạy lại

```sh
# Python: cần lerobot 0.6.1, torch, onnx, onnxruntime, onnxconverter-common
python tools/spikes/onnx/export_act.py --checkpoint <thư mục checkpoint> --out <thư mục ra> --n 100
# --reuse: dùng lại ref.npz (trọng tài) và act_fp32.onnx đã có

# Trình duyệt: cần Chrome; sau khi đã có <thư mục ra>
pnpm i
sh tools/spikes/onnx/run-browser.sh <thư mục ra>     # CASES="fp32:webgpu" để chạy riêng một ca
# kết quả: tools/spikes/onnx/out/bench-<model>-<ep>.json
```

Kết quả gốc: `ket-qua/2026-11-21-*.json`. Ca wasm đo trên bản đồ thị trước khi sửa ghép token (cùng phép tính, khác cách ghép); ca WebGPU đo trên bản đã sửa.
