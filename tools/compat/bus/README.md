# tools/compat/bus

Đối chiếu bus Feetech với LeRobot 0.6.1, không cần phần cứng:

- `fixtures/`: bảng thanh ghi, mã hoá sign-magnitude, gói tin SDK sinh ra, và `ops.json`
  (format `faibotic-compat/bus-ops@1`: byte host gửi lên dây cho từng thao tác của `FeetechMotorsBus`,
  gồm ping, read, write, sync_read, sync_write, write_calibration, read_calibration, enable/disable_torque,
  reset_calibration, set_half_turn_homings). Test TS (`packages/feetech/test/golden.test.ts`, T1.1) chạy cùng
  thao tác trên bus ảo và đòi trùng từng byte.
- `tests/`: pytest kiểm fixture đã commit vẫn trùng LeRobot đang cài; `test_vbus_pty.py` (T1.3) cho
  `SOFollower` của LeRobot chạy handshake, calibrate, configure, đọc, ghi trên `VirtualStsBus` qua pty
  (`pnpm --filter @faibotic/sim vbus:serve`), theo kịch bản `fixtures/calib-scenario.json`; file calibration
  phải trùng `fixtures/calib-lerobot.json` (test TS của HAL dùng cùng file, T1.7). Trên macOS, pty từ chối
  baud 1.000.000 nên test bỏ qua bước đặt baud riêng của pyserial (không đổi byte trên dây).
- `test_configure_pty.py` (T1.8): `SOFollower.configure()` và `SOLeader.configure()` chạy qua pty từ trạng thái
  đầu `fixtures/configure-init.json` (`vbus:serve --init`); chuỗi lệnh ghi và ảnh chụp bộ nhớ servo cuối
  (`--dump`, cả bản lưu EEPROM) phải trùng `fixtures/configure-lerobot.json`. Test TS
  `packages/hal/test/configure.test.ts` đòi trùng cùng file, trừ một SYNC_WRITE soft start.
  Ghi lại: `UPDATE_FIXTURES=1 … run.sh -k configure && pnpm prettier --write tools/compat/bus/fixtures`.
- `fixtures/m1lite-calib.json` (ML.4): calibrate của `faibot_m1_lite` chạy bằng LeRobot 0.6.1 trên hai bus giả
  (như `FaibotM1Lite.calibrate`: tay theo nửa vòng và biên độ, `wrist_roll` 0–4095, bánh kiểu LeKiwi offset 0 và
  biên 0–4095, lift không vào file), cho ba cấu hình: `single`, `paired`, `single-sts3250`. `sts3095` không có trong
  0.6.1: bảng được vá lúc sinh (model 2569, 4096 bước, chưa xác minh trên servo thật) rồi gỡ. Ghi: file calibration
  (byte `draccus.dump`), chuỗi giá trị thô ghi xuống Operating_Mode/Homing_Offset/Min/Max từng servo và giá trị cuối,
  quy đổi bước ↔ độ/% (`_normalize`, `_unnormalize`), `sync_read` và `sync_write` Goal_Position có quy đổi. Test TS
  `packages/hal/test/m1-lite-compat.test.ts` chạy plugin trên `VirtualStsBus` cùng đầu vào và đòi trùng từng bit;
  `tests/test_m1lite_calib.py` kiểm hình dạng fixture và bản vá không rò.

```sh
COMPAT_PYTHON=$HOME/lerobot-env/bin/python sh tools/compat/bus/run.sh
$COMPAT_PYTHON tools/compat/bus/gen_fixtures.py && pnpm prettier --write tools/compat/bus/fixtures
pnpm --filter @faibotic/sim vbus:serve   # in VBUS_PTY=/dev/ttys…; LeRobot mở cổng này như USB thật
```
