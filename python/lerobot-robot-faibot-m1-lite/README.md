# lerobot_robot_faibot_m1_lite

Plugin ngoài cây cho LeRobot 0.6.1 (không fork): robot `faibot_m1_lite` (Faibot M1 v0.5 bản gọn: 2 tay 5+1, đế 3 bánh
omni, lift, 3 camera) và teleop gộp `faibot_m1_lite_leader` (bàn phím + 0, 1 hoặc 2 leader SO-101). **Chưa chạy trên
phần cứng thật**: cờ `M1_LITE_HARDWARE_READY = False` chặn kết nối cổng serial thật; bus giả (`sim`) chạy đầy đủ.

## Hai chế độ

| `--robot.mode` | Phần cứng | `robot_type` của dataset | `action` / `observation.state` |
|---|---|---|---|
| `di_dong` (mặc định) | 2 tay, 3 camera, đế 3 bánh, lift | `faibot_m1_lite` | 16 chiều |
| `tram_ban` | 2 tay, 3 camera (trạm đặt trên bàn) | `faibot_m1_lite_tram_ban` | 12 chiều tay |

Cùng `--robot.type=faibot_m1_lite`; chế độ đổi `robot.name`, nên `lerobot-record` ghi đúng `robot_type`. Lúc kết nối
plugin ping ID bánh và lift: chọn `di_dong` mà không thấy, hoặc `tram_ban` mà thấy, thì báo `hal.config_mismatch` kèm
chế độ gợi ý và đóng cổng, không tự đổi. Ở `tram_ban` gói duy nhất tới ID bánh, lift là ping đó. Hai chế độ dùng chung
một file calibration tay (thư mục `faibot_m1_lite`); calibrate lại ở trạm bàn giữ mục bánh đã có. Teleop
`faibot_m1_lite_leader` theo chế độ của robot (khai `--teleop.mode` thì phải khớp); ở trạm bàn không có phím đế, lift.

## Cài

```sh
pip install -e python/lerobot-robot-faibot-m1-lite   # trong môi trường đã có lerobot[feetech]==0.6.1
```

`lerobot-record`, `-teleoperate`, `-calibrate`... gọi `register_third_party_plugins()`, tìm gói theo tên phân phối
`lerobot_robot_*` và import nó; import là đủ đăng ký robot, teleop và camera giả `faibot_m1_lite_sim`.

## Ghi dataset

Bộ cơ bản, không leader (bàn phím):

```sh
lerobot-record --robot.type=faibot_m1_lite --robot.id=m1 \
  --robot.ports="{left: /dev/ttyACM0, right: /dev/ttyACM1}" \
  --teleop.type=faibot_m1_lite_leader \
  --dataset.repo_id=<user>/m1-demo --dataset.single_task="Gắp khối" --dataset.num_episodes=5
```

Trạm bàn (2 tay, 3 camera; dataset 12 chiều, `robot_type = faibot_m1_lite_tram_ban`):

```sh
lerobot-record --robot.type=faibot_m1_lite --robot.mode=tram_ban --robot.id=m1 \
  --robot.ports="{left: /dev/ttyACM0, right: /dev/ttyACM1}" \
  --teleop.type=faibot_m1_lite_leader \
  --dataset.repo_id=<user>/m1-ban-demo --dataset.single_task="Gắp khối" --dataset.num_episodes=5
```

Gói nâng cấp, một leader SO-101 lái hai tay đối xứng (`left` | `right` | `mirror`); hai leader thì thay bằng
`--teleop.left_leader_port=... --teleop.right_leader_port=...`:

```sh
lerobot-record --robot.type=faibot_m1_lite --robot.id=m1 \
  --robot.ports="{left: /dev/ttyACM0, right: /dev/ttyACM1}" \
  --teleop.type=faibot_m1_lite_leader --teleop.id=so101 \
  --teleop.leader_port=/dev/ttyACM2 --teleop.leader_mode=mirror \
  --dataset.repo_id=<user>/m1-demo --dataset.single_task="Gắp khối" --dataset.num_episodes=5
```

Chạy không phần cứng: `--robot.ports="{left: sim, right: sim}"`, `--teleop.leader_port=sim`, và camera giả
`--robot.cameras="{forward: {type: faibot_m1_lite_sim, width: 640, height: 480, fps: 30}, wrist_left: ..., wrist_right: ...}"`.
Bus giả chưa có file calibration thì dùng calibration giả trong bộ nhớ (không lưu file).

Dataset: `action` và `observation.state` 16 chiều (`arm_left_*` 6, `arm_right_*` 6, `x.vel`, `y.vel`, `theta.vel`,
`lift_axis.height_mm`), khớp tay theo độ (kẹp theo %), 3 camera `forward`, `wrist_left`, `wrist_right` (docs/M1-LITE-lerobot.md mục 1.2, 5).
Trạm bàn: chỉ 12 khoá tay đầu, cùng thứ tự (mục 1.3).

## Cấu hình servo

`--robot.layout=single` (mặc định, servo đơn), `paired` (mẫu ghép đôi vai và khuỷu) hoặc đường dẫn file JSON
`faibot-m1-lite-servos/1`. Gói đọc **cùng file** với plugin HAL của core (`src/lerobot_robot_faibot_m1_lite/layouts` là
liên kết tới `packages/hal/src/plugins/m1-lite/layouts`) và kiểm fail closed như bộ kiểm TS `layout.ts`; test chạy cả
hai bộ kiểm trên cùng các ca lỗi và so mã lỗi. File calibration LeRobot có một mục cho mỗi servo tay (servo B của cặp là
`<khớp>_b`) và 3 bánh (offset 0, biên 0–4095); lift không có trong file. Trạm bàn đọc cùng file, chỉ dùng phần
`arm`; ID bánh và lift trong file chỉ để dò lệch chế độ (chưa có file riêng cho trạm bàn).

## An toàn mặc định

| | Mặc định | Mở khi |
|---|---|---|
| Phần cứng thật | Từ chối `connect()` trước khi mở cổng | PR riêng bật `M1_LITE_HARDWARE_READY` (mục 1.1 điều 3) |
| Đế | Khoá: lệnh đế ép 0, bánh không bật torque | Cấu hình đủ `base_wheel_radius_m`, `base_radius_m`, `base_max_wheel_raw`, `base_limits` (trần theo độ cao lift), `base_wheel_acceleration`, `base_wheel_torque_limit` |
| Lift | Khoá, không đọc/ghi servo lift, ghi 0.0 | Chưa có về gốc (chờ câu R-1) |
| Đế, lift trong action | Bỏ (đế 0, lift giữ) như runtime core làm với policy | `--robot.allow_base_lift_from_action=true`, chỉ khi lái bằng teleop, không khi rollout policy |

Ghép đôi: A và B nhận cùng goal theo dấu; lệch vị trí hoặc chênh tải vượt ngưỡng trong `faultCycles` lần đọc liên tiếp
thì tắt torque cả cặp và báo `hal.pair_mismatch`.

## Bàn phím

Keymap LeKiwi: `w/s` tiến lùi, `a/d` sang trái/phải, `z/x` quay, `r/f` đổi mức tốc độ; `u/j` nâng hạ lift. Không có
phím thoát. Không leader: `1`/`2` chọn tay trái/phải; `t/g` shoulder_pan, `y/h` shoulder_lift, `i/k` elbow_flex, `o/l`
wrist_flex, `p/;` wrist_roll, `v/c` mở/đóng kẹp. Bàn phím cần `pynput` và phiên X11/macOS/Windows; thiếu thì đế, lift,
nhích khớp đứng yên.

## Test

```sh
cd python/lerobot-robot-faibot-m1-lite
python -m ruff check . && python -m ruff format --check . && python -m pytest
```

## Nguồn

Tên feature và mục `sts3095` (model 2569, chưa xác minh) theo lerobot_alohamini `d78dd5c` (Apache-2.0); động học đế gọi
thẳng hàm LeKiwi của LeRobot 0.6.1 (Apache-2.0), không chép code. Xem NOTICE ở gốc repo.
