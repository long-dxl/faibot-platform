# Job train trên HF Jobs (C15)

Phiên bản bố cục: `FAIBOTIC_JOB_SPEC=1`. Bên dựng job: `packages/train` (`buildTrainJobBody`). Bên chạy trong job: `job/train_job.py`. Đổi tên hay nghĩa một biến thì tăng phiên bản ở cả hai nơi.

## Kịch bản tới job thế nào

1. Repo kịch bản là repo **model công khai** của Faibotic (`TrainScripts.repo`), chứa các file theo đúng đường dẫn trong repo core: `tools/train-job/job/*.py` và, khi đã có, `tools/export-onnx/*.py`.
2. Mỗi bản phát hành Studio ghi cứng **mã commit 40 hex** của repo kịch bản (`TrainScripts.revision`; tên nhánh bị từ chối) và danh sách SHA-256 từng file (`packages/train/src/manifest.gen.ts`, sinh bằng `node tools/train-job/manifest.mjs`; test đỏ khi danh sách lệch file).
3. Job mount repo kịch bản bằng `volumes` (`type`, `source`, `revision` = mã commit, `mountPath: /faibotic`, `readOnly: true`).
4. Lệnh của job là `python -c <BOOTSTRAP_PY>` (inline, ngắn): kiểm SHA-256 từng file trong danh sách. Không thấy file ở volume thì **dự phòng**: tải từng file qua `https://huggingface.co/<repo>/resolve/<commit>/<đường dẫn>` (không gửi token), rồi kiểm như trên. Lệch một file: in `FAIBOTIC_ERROR train.scripts_mismatch <các file>`, thoát mã 3, không chạy gì. Khớp: chạy `tools/train-job/job/train_job.py` bằng cùng trình Python.

## Thân yêu cầu `POST /api/jobs/{namespace}`

| Trường | Giá trị |
|---|---|
| `dockerImage` | `huggingface/lerobot-gpu@sha256:f4db149bd5cf04fc7c0c723246bb3260b67652c76b528525edafcaca21bb6872` (`latest` tra 21/11/2026, khoảng 5,0 GB nén) |
| `command` | `["python", "-c", BOOTSTRAP_PY]` |
| `flavor` | theo `TrainSpec.flavor`, phải có trong `GET /api/jobs/hardware` |
| `timeoutSeconds` | bắt buộc, 1–86.400; trần chi phí |
| `secrets` | `{ "HF_TOKEN": <token của phiên> }`; token không nằm ở trường nào khác |
| `labels` | `{ "name": "faibotic-train", "lerobot": "true" }` |
| `volumes` | một volume repo kịch bản như trên |
| `environment` | bảng dưới |

| Biến | Nghĩa |
|---|---|
| `FAIBOTIC_JOB_SPEC` | `1` |
| `FAIBOTIC_POLICY` | `act` (v1 chỉ ACT) |
| `FAIBOTIC_DATASET`, `FAIBOTIC_DATASET_REVISION` | repo dataset, revision (tuỳ chọn) |
| `FAIBOTIC_OUTPUT_REPO` | repo model nhận kết quả, thuộc namespace của phiên; tạo riêng tư nếu chưa có |
| `FAIBOTIC_STEPS`, `FAIBOTIC_BATCH_SIZE`, `FAIBOTIC_SEED` | tham số `lerobot-train` |
| `FAIBOTIC_EXPORT_ONNX` | `1` (mặc định) hoặc `0` |
| `FAIBOTIC_SCRIPTS_REPO`, `_REPO_TYPE`, `_REVISION`, `_DIR`, `_SHA256` | repo kịch bản, mã commit, nơi mount, danh sách SHA-256 (JSON) |
| `FAIBOTIC_ENTRY` | `tools/train-job/job/train_job.py` |
| `FAIBOTIC_IMAGE` | image đã ghim, ghi vào metadata |

Chỉ dùng khi test, Studio không đặt: `FAIBOTIC_SKIP_INSTALL`, `FAIBOTIC_DATASET_ROOT`, `FAIBOTIC_WORKDIR`, `FAIBOTIC_FAKE_HUB_DIR`, `FAIBOTIC_PUSH`.

## Các bước trong job

1. `pip install lerobot==0.6.1 onnx==1.23.2 onnxruntime==1.32.0`.
2. Tự kiểm trong tiến trình mới: `lerobot.__version__ == "0.6.1"`, lệch thì `train.lerobot_version`. Đọc `meta/info.json` của dataset: `codebase_version == "v3.0"`, lệch thì `train.dataset_version`. Log in `FAIBOTIC lerobot_version=…` và `FAIBOTIC codebase_version=…`.
3. `lerobot-train --policy.type=act --dataset.repo_id=… --steps=… --batch_size=… --save_freq=<steps> --log_freq=<steps/20> --policy.push_to_hub=false --wandb.enable=false`. Lỗi thì `train.train_failed`.
4. Khi `FAIBOTIC_EXPORT_ONNX=1`: `python tools/export-onnx/export_act.py --checkpoint <checkpoints/last/pretrained_model> --out <thư mục>`. Hợp đồng với WP-502: công cụ ghi `model.onnx` và `model.policy.json` (`PolicySpec`) vào `--out`, tự so với LeRobot và thoát mã khác 0 khi lệch quá 1e-4. Thiếu công cụ, thoát lỗi hoặc thiếu file: `train.export_failed`, không đẩy gì.
5. Đẩy lên `FAIBOTIC_OUTPUT_REPO` trong **một commit** (`upload_folder`, token từ `HF_TOKEN`); lỗi thì `train.push_failed`.

Mọi dòng log đi qua bộ che token (giá trị `HF_TOKEN` và mọi chuỗi dạng `hf_…`). Lỗi in đúng một dòng `FAIBOTIC_ERROR <mã train.*> <lý do>` rồi thoát mã 3; `packages/train` đọc mã này từ log. Xong in `FAIBOTIC_RESULT {loss_first, loss_last, onnx, duration_s}`.

## Bố cục đầu ra trên Hub (repo model)

| File | Nguồn |
|---|---|
| `config.json`, `model.safetensors`, `train_config.json`, `policy_preprocessor*.json/.safetensors`, `policy_postprocessor*.json/.safetensors` | nguyên thư mục `pretrained_model` của LeRobot 0.6.1; `ACTPolicy.from_pretrained(<repo>)` load được |
| `model.onnx`, `model.policy.json` | công cụ xuất ONNX; chuẩn hoá nằm trong đồ thị, thông số đi kèm trong `model.policy.json` |
| `faibotic_train.json` | metadata: phiên bản LeRobot, `codebase_version`, dataset, tham số, chuỗi `[bước, loss]`, `loss_first`, `loss_last`, thời gian, image, repo và commit kịch bản |

## Phát hành repo kịch bản (cần người có quyền ghi repo của Faibotic)

```sh
node tools/train-job/manifest.mjs --check
hf upload Faibotic/train-job tools/train-job/job tools/train-job/job --repo-type model
# khi WP-502 xong: hf upload Faibotic/train-job tools/export-onnx/export_act.py tools/export-onnx/export_act.py --repo-type model
```

Lấy mã commit vừa tạo, ghi vào cấu hình `TrainScripts` của bản Studio.
