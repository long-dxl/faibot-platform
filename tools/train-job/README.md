# train-job

Kịch bản chạy trong HF Jobs: cài `lerobot==0.6.1`, tự kiểm phiên bản LeRobot và dataset, `lerobot-train`, xuất ONNX, đẩy kết quả lên Hub. Hợp đồng đầy đủ (tham số, biến môi trường, cách kịch bản tới job, bố cục đầu ra): `SPEC.md`.

- `job/train_job.py`: kịch bản chính.
- `manifest.mjs`: sinh danh sách SHA-256 mà Studio gửi vào job (`packages/train/src/manifest.gen.ts`). Sửa kịch bản thì chạy lại.
- `probe/`: bài thử job rẻ (WP-011).
- `submit-real.ts`: job train thử thật (dataset tổng hợp, `cpu-basic`, timeout 2400 s, không ONNX). Mặc định dry-run, không gọi mạng; `--yes` mới ghi lên Hub và tạo job. Trước mọi bước ghi, script tra giá `GET /api/jobs/hardware` và dừng nếu ước chi phí vượt trần: flavor khác `cpu-basic` bắt buộc `--max-cost-usd` (tối đa 1 USD), `cpu-basic` không nêu thì trần 0,05 USD (ngưỡng tạm). Token chỉ lấy từ `HF_TOKEN`.

```sh
pnpm vitest run --project train-job                 # probe, submit-real
HF_TOKEN=... node tools/train-job/submit-real.ts <namespace>         # dry-run; thêm --yes để chạy thật
COMPAT_PYTHON=~/lerobot-env/bin/python sh tools/train-job/run.sh             # T4.1, T4.3 (vài phút)
COMPAT_PYTHON=~/lerobot-env/bin/python sh tools/train-job/run.sh -m "not slow"
```
