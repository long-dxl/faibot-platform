# compat

Test đối chiếu thư viện TypeScript với LeRobot 0.6.1 (pytest + ruff). LeRobot Python là trọng tài: một ca chỉ được coi là đúng khi kết quả trùng với hàm gốc của LeRobot.

Cần một môi trường Python 3.12 đã cài `lerobot[feetech,dataset,training]==0.6.1`, `pytest`, `ruff` (bản ghim ở `pyproject.toml`). Thư mục này không tự tạo venv.

```sh
export COMPAT_PYTHON=/đường/dẫn/venv/bin/python
sh tools/compat/run.sh                                         # ruff, sinh ca TS, pytest
sh tools/compat/gen-fixtures.sh                                # sinh lại fixture
```

Định dạng fixture: `fixtures/FORMAT.md`. Dataset tổng hợp: `synth/README.md`. Cổng video (mp4 có đọc được như LeRobot không, T3.0): `python -m faibotic_compat.video_gate <file|thư mục> --fps 30 --gop 2`.

macOS: torchcodec 0.11 cần FFmpeg 4–8 dạng thư viện dùng chung; nếu Homebrew cài FFmpeg mới hơn, `run.sh` tự cho torchcodec mượn FFmpeg đi kèm PyAV (`faibotic_compat/ffshim.py`, chỉ tạo symlink trong thư mục tạm).

Chuyển mã video của dataset sang AV1 (như LeRobot 0.6.1 mặc định: libsvtav1, g=2, crf 30), để gộp dataset Studio ghi H.264 với dataset Python: `python -m faibotic_compat.transcode <nguồn> <đích>`. Parquet giữ nguyên, khối `info` video ghi lại bằng `get_video_info` của LeRobot. Train thử ACT trên CPU so H.264 với AV1: `python -m faibotic_compat.train_codec_ab <thư mục> --steps 200`. `lerobot-dataset-viz` (test `test_transcode.py`) cần `rerun-sdk` của extra `lerobot[dataset-viz]`; thiếu thì test bỏ qua.

Dataset Faibot M1 (TM.13, `tests/test_dataset_v3_m1.py`): ca 13 khớp, 3 camera do `m1-dataset.test.ts` ghi, mp4 H.264 mã hoá bằng `ffmpeg` (libx264) vì Node không có WebCodecs, nên máy chạy `run.sh` cần `ffmpeg` trong `PATH`. So với dataset LeRobot Python tự ghi từ cùng khung (AV1 mặc định: H.264 của LeRobot 0.6.1 lỗi khi ghép mp4).

Dataset Faibot M1 bản gọn (ML.11, `tests/test_dataset_v3_m1_lite.py`): dict feature 16 chiều + 3 camera viết tay trong test, chạy `hw_to_dataset_features` và đường `lerobot-record` của LeRobot 0.6.1, so với meta core (`m1-lite-meta.json` do `m1-lite-dataset.test.ts` ghi); dataset core 3 camera 640×480 H.264 (ffmpeg) so với dataset LeRobot tự ghi bằng chính features LeRobot vừa dựng.

Thư mục `bus/` (đối chứng bus ảo qua pty) do nhóm driver giữ.
