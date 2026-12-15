# @faibotic/lerobot-compat

Lớp tương thích LeRobot 0.6.1. Mỗi bản LeRobot là một adapter riêng (`v0_6_1`); kết quả phải trùng từng bit với LeRobot Python, kiểm bằng `tools/compat`.

Hiện có: `v0_6_1.createNormalizer` (thô ↔ độ / phần trăm, giống `_normalize`/`_unnormalize`, kể cả nhánh độ không kẹp biên và không đảo dấu theo `drive_mode`). `v0_6_1.parseCalibrationJson`/`formatCalibrationJson` (file calibration trùng từng byte với `draccus` của LeRobot), `writeCalibrationPlan` (lệnh ghi thanh ghi như `write_calibration`). `createV3Writer` (đường xuất riêng `@faibotic/lerobot-compat/dataset-v3`, chỉ nhập trong worker tải lười) ghi dataset v3.0 phần lõi (parquet data, `meta/episodes`, `meta/tasks.parquet`, `meta/info.json`; mỗi episode một file), `LeRobotDataset` 0.6.1 load được và trùng bản LeRobot tự ghi (`tools/compat/tests/test_dataset_v3.py`). Parquet qua parquet-wasm 0.9.0 (MIT/Apache-2.0) và @uwdata/flechette 2.8.1 (BSD-3-Clause); trên trình duyệt truyền module parquet-wasm đã `init` vào `parquetEncoder`.

## Dataset Faibot M1

`v0_6_1.m1DatasetMeta({ repoId, fps, cameras })` dựng `DatasetMeta` cho M1 như `lerobot-record` dựng cho robot 13 khớp (trùng meta mà runtime dựng cho follower `faibot_m1`):

- `robot_type = 'faibot_m1'`;
- `action`, `observation.state`: float32 `[13]`, `names` `<khớp>.pos` theo thứ tự `spec.all_joint_names()` của SDK M1: `left_pan, left_shoulder, left_elbow, left_wrist_flex, left_wrist_roll, left_gripper`, cùng sáu khớp đó của tay phải, rồi `lift`;
- mỗi camera một cột video `observation.images.<tên>` (ví dụ `head`, `left_wrist`, `right_wrist`), thứ tự theo cấu hình, mỗi camera một cỡ ảnh riêng được.

Đơn vị là đơn vị của `ArmDevice` M1, ghi thẳng không quy đổi (`v0_6_1.M1_JOINT_UNITS`): 10 khớp quay theo độ, hai kẹp 0–100 % độ mở, lift % hành trình (0 = 0 m, 100 = 0,5 m). LeRobot 0.6.1 không có chỗ ghi đơn vị trong `info.json` (`DatasetInfo.from_dict` bỏ khoá lạ), nên đơn vị chỉ nằm ở hằng này và ở đây.

`v0_6_1.checkM1Info(info)` / `checkM1Meta(meta)` kiểm một dataset đúng quy ước trên (sai loại robot, sai thứ tự hay số khớp, cột lạ đều bị từ chối). `readM1Dataset(store, decode)` (đường `dataset-v3`) đọc lại dataset M1 do writer này hay LeRobot Python ghi: `action`, `observation.state` từng episode theo `frame_index`, đường dẫn mp4 từng camera, `stats.json`; chỉ lấy các episode `info.json` đã chốt. Ghi, stats, ghi tiếp, khôi phục dùng chung writer v3. Đối chiếu LeRobot 0.6.1: `tools/compat/tests/test_dataset_v3_m1.py` (TM.13).

Đường dẫn calibration kiểu LeRobot (`calibrationRelativePath`) chỉ dành cho SO-101; M1 dùng `faibot-m1-calibration/1` của hal.

## Dataset Faibot M1 bản gọn

`v0_6_1.m1LiteDatasetMeta({ repoId, fps? })` dựng `DatasetMeta` cho M1 bản gọn (`robot_type = 'faibot_m1_lite'`), như `lerobot-record` 0.6.1 dựng từ 16 khớp và 3 camera:

- `action`, `observation.state`: float32 `[16]`, cùng tên, cùng thứ tự (`v0_6_1.M1_LITE_NAMES`): `arm_left_{shoulder_pan,shoulder_lift,elbow_flex,wrist_flex,wrist_roll,gripper}.pos`, sáu khớp đó của tay phải (`arm_right_…`), `x.vel`, `y.vel`, `theta.vel`, `lift_axis.height_mm`. Tay 5+1, không có `wrist_yaw`; tên là tập con của AlohaMini2 nên không trộn trực tiếp với dataset 18 chiều;
- camera `observation.images.forward`, `wrist_left`, `wrist_right`: video `[480, 640, 3]`, H.264;
- `fps` 30, hoặc 15 cho cả dataset khi mã hoá 3 luồng không kịp; fps khác bị từ chối.

Đơn vị và chuẩn hoá (`v0_6_1.M1_LITE_CHANNELS`): khớp tay theo độ (`degrees`), kẹp 0–100 % độ mở (`range_0_100`, 0 đóng), `x.vel`/`y.vel` m/s (tiến, sang trái là dương), `theta.vel` độ/s (ngược chiều kim đồng hồ nhìn từ trên là dương), lift mm từ gốc.

`v0_6_1.checkM1LiteInfo(info)` / `checkM1LiteMeta(meta)` từ chối sai `robot_type`, fps, `codebase_version`, tên, thứ tự, shape, dtype, thiếu hay thừa camera, thứ tự khoá, khối `info` video lệch fps hay cỡ ảnh, cột lạ; `M1LiteDatasetError.field` chỉ trường hỏng. `checkM1LiteMeta` thêm điều kiện codec H.264; `checkM1LiteInfo` không kiểm codec (dataset đã chuyển sang AV1 vẫn hợp lệ). `readM1LiteDataset(store, decode)` (đường `dataset-v3`) đọc lại như `readM1Dataset`. Đối chiếu LeRobot 0.6.1: `tools/compat/tests/test_dataset_v3_m1_lite.py` (ML.11): meta core so với `hw_to_dataset_features` chạy trên dict feature viết tay trong test Python, dataset core so với dataset LeRobot tự ghi.

Bản 13 chiều (`m1.ts`) giữ tới khi đường ghi M1 bản gọn từ runtime xanh.

## Stats

Mỗi `endEpisode` writer tính stats như `compute_stats.py` 0.6.1: cột `stats/…` trong `meta/episodes`, `meta/stats.json` gộp dần như `save_episode`, cùng khoá và shape với LeRobot.

- Cột số (`action`, `observation.state`, `timestamp`, các cột chỉ số): khớp từng bit với LeRobot Python.
- Cột ảnh: xấp xỉ. Writer đọc điểm ảnh ở khung 0, 6, 12, … (5 khung mỗi giây ở 30 fps), thu nhỏ như `auto_downsample_height_width`, chỉ giữ histogram 256 giá trị mỗi kênh của mỗi khung (3 kB); quá 600 khung mỗi camera thì bỏ một nửa và gấp đôi bước. Chốt episode chỉ cộng histogram; tổng tính chính xác thay vì cộng float32 tuần tự như NumPy. LeRobot lấy `sample_indices(độ dài episode)` khung, nên khung dùng và `count` khác. Đo trên ảnh camera giả 640×480 (`tools/compat/tests/test_dataset_v3_stats.py`): mean lệch 0,0062, std 0,0017, quantile 0,0078, min/max 0,0039 trên thang [0, 1]; dung sai test: mean/std 0,02, min/max/quantile 0,05. Ảnh camera thật có thể lệch khác.
- Lý do chấp nhận xấp xỉ: LeRobot 0.6.1 mặc định `use_imagenet_stats=True` (`configs/default.py`, `datasets/factory.py`), khi train stats camera được thay bằng stats ImageNet, nên stats ảnh trong dataset không ảnh hưởng train mặc định. Khớp từng bit cần đệm mọi khung (hàng trăm MB mỗi episode) và làm trễ nhịp ghi.

Recorder từ chối mở episode (`dataset.quota`, `reason = 'insufficient_space'`) khi kho, sau phần `minFreeBytes` kho giữ lại, không đủ chỗ cho 60 s ghi (ước theo video và parquet, biên 1,5).

```sh
pnpm i
pnpm vitest run --project @faibotic/lerobot-compat
COMPAT_PYTHON=/đường/dẫn/venv/bin/python sh tools/compat/run.sh
```
