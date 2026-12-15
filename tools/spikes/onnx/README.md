# Bài thử ONNX ACT (T5.0)

Xuất ACT (LeRobot 0.6.1) kèm chuẩn hoá ra ONNX, đo lệch so với LeRobot và thời gian suy luận trong Chrome (EP WebGPU, wasm). Kết quả và cách chạy: `KET-QUA.md`.

- `export_act.py`: xuất fp32, đổi fp16, so với đường LeRobot nguyên bản, ghi quan sát mẫu cho trình duyệt.
- `run-browser.sh`, `src/`: trang đo trong worker với header bảo mật của Studio.
- `public/`, `out/`: sinh khi chạy, không commit (model khoảng 200 MB).
