# Dataset SO-101 tổng hợp bản 1

Dataset LeRobot v3.0 sinh từ cảnh bàn của `packages/sim` (chế độ Tự xếp, có seed), dùng để train thử ACT và export ONNX trước khi Studio ghi được dataset. Không commit dataset; sinh lại khi cần.

- Bước 1 (Node): `export-trajectories.ts` chạy Tự xếp theo từng seed, xuất `observation.state`/`action` 30 Hz (đơn vị LeRobot: độ, gripper 0–100) và vị trí khối, tay.
- Bước 2 (Python): `write_dataset.py` vẽ ảnh 96×96 nhìn từ trên xuống và ghi bằng `LeRobotDataset.create` của LeRobot 0.6.1 (`robot_type = so_follower`, camera `observation.images.top`, video AV1 theo mặc định của LeRobot).

```sh
export COMPAT_PYTHON=/đường/dẫn/venv/bin/python
sh tools/compat/synth/build.sh                 # 30 episode, seed 1..30 → tools/compat/synth/out/dataset
sh tools/compat/synth/build.sh /tmp/synth 50 1 # thư mục, số episode, seed đầu
```

Load: `LeRobotDataset("faibotic/synth-so101-tabletop-v1", root="tools/compat/synth/out/dataset")`. Bộ 30 episode: 15.439 khung, 6,6 MB. Test T3.10: `tools/compat/tests/test_synth.py` (chạy trong `tools/compat/run.sh`).
