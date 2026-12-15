# export-onnx

Xuất policy ACT ra ONNX kèm chuẩn hoá; test sai lệch so với PyTorch.

Chữ ký ONNX của ACT đã xuất (C11, `packages/policy/src/spec.ts`):

| Tên | Kiểu, chiều | Ghi chú |
|---|---|---|
| vào `observation.state` | float32 `[1, S]` | đơn vị LeRobot (độ hoặc phần trăm) |
| vào `observation.images.<camera>` | float32 `[1, 3, H, W]` | RGB trong [0, 1], đã resize |
| ra `action` | float32 `[1, chunk_size, A]` | đã bỏ chuẩn hoá, đơn vị LeRobot |

Chuẩn hoá theo thống kê dataset nằm trong đồ thị ONNX. Chữ ký đi kèm trong file `*.policy.json` (`PolicySpec`).

## `tiny/`: model tí hon cho e2e (WP-506)

`tiny/tiny-act.onnx` (khoảng 4,6 KB) cùng chữ ký với ACT cho SO-101: 6 khớp, hai camera `front`, `wrist` 640x480, cụm 100 bước. Không có trọng số học: `action[t] = state + 2·sin(2π(t+1)/100 + 0,7·j) + 1e-3·(độ sáng TB − 0,5)`. Dùng cho test hợp đồng `PolicyRuntime` (T5.4) và e2e rollout trước khi có model thật.

Sinh lại (cần `torch` của `~/lerobot-env` và gói `onnx`):

```sh
python tools/export-onnx/tiny/make_tiny.py
```

## Xuất ACT (WP-502, T5.3)

Một lệnh, chạy trong job train (C15) sau `lerobot-train`, trên môi trường có `lerobot==0.6.1` cộng `requirements.txt` (onnx 1.23.2 Apache-2.0, onnxruntime 1.32.0 MIT):

```sh
pip install -r tools/export-onnx/requirements.txt
python tools/export-onnx/export_act.py \
  --checkpoint outputs/train/<run>/checkpoints/last/pretrained_model \
  --dataset-repo-id <namespace>/<dataset> [--dataset-root <thư mục>] --out <thư mục ra>
```

- Đầu ra: `model.onnx` (fp32, opset 17), `model.policy.json` (`PolicySpec`), `export-report.json`.
- Chuẩn hoá và bỏ chuẩn hoá nằm trong đồ thị, dùng chính bước `NormalizerProcessorStep`/`UnnormalizerProcessorStep` của checkpoint. `metadata_props` của file ONNX: `faibotic.policy_spec`, `faibotic.lerobot_version`, `faibotic.exporter_commit` (tham số `--tool-commit`, biến `FAIBOTIC_TOOL_COMMIT`, hoặc git), `faibotic.exporter_sha256`, `faibotic.check` (độ lệch), `faibotic.normalization` (thông số chuẩn hoá).
- Tự kiểm: 100 quan sát lấy đều từ dataset, so với đường LeRobot nguyên bản (`predict_action_chunk` cùng pre/post processor, CPU fp32). Lệch quá 1e-4 thì mã thoát 3 và không ghi `model.onnx`. Mã thoát 2: checkpoint không hỗ trợ (không phải ACT, có temporal ensembling, environment_state, rename_map).
- Đồ thị viết lại đường suy luận của `ACT.forward` (eval, không VAE) để ghép token bằng `torch.cat`, vì đồ thị gốc không chạy trên EP WebGPU (ADR 0008 mục 12). Không có biến thể fp16.

Test T5.3 (dataset tổng hợp 3 episode → `lerobot-train` 2 bước CPU → xuất): `COMPAT_PYTHON=<python có lerobot[training]==0.6.1> sh tools/export-onnx/run.sh`.

## M1 bản gọn (ML.12)

`tests/test_m1lite_act.py`: dataset tổng hợp 12 chiều (`tram_ban`) và 16 chiều (`di_dong`) với 3 camera `forward`, `wrist_left`, `wrist_right` 96×128 → `lerobot-train` 2 bước CPU → xuất. Cổng là ngưỡng fp32 hiện có (lệch ≤ 1e-4 trên 100 quan sát với ORT CPU, và trên 20 quan sát với runtime web EP wasm trong Node). fp16 chỉ đo, so ngưỡng tạm 1e-2 (cần `onnxconverter-common`, không có thì bỏ qua). `ML12_OUT=<thư mục>` ghi số đo ra `ml12-<mode>.json`. Thời gian WebGPU đo trên Mac.
