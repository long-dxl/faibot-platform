# @faibotic/hal

Lớp trừu tượng tay robot theo C4: `FeetechArmDevice` (đọc/ghi bằng một SYNC_READ/SYNC_WRITE mỗi bus, quy đổi
bằng `@faibotic/lerobot-compat`, `applyCalibration` = `write_calibration`, `readCalibration` = `read_calibration`,
bật torque kiểu soft start, `disconnect` tắt torque trước khi đóng, `diagnose` trả mã lỗi), quy trình calibrate
theo LeRobot 0.6.1 (prepare → center → range → finish; `cancel` ghi lại bản chụp), plugin `so101_follower`,
`so101_leader`, và plugin tay giả `fake7_follower`/`fake7_leader` (7 khớp, hai bus `base`/`wrist`, ID trùng giữa
hai bus; WP-106, T1.6) để kiểm `ArmPlugin` không gắn cứng với SO-101. Test: byte trên dây trùng `FeetechMotorsBus` (T1.4), calibrate trên bus ảo ra file trùng LeRobot
Python cùng kịch bản, huỷ giữa chừng trả thanh ghi về bản chụp, diagnose cho từng lỗi giả (T1.7).

Torque khi kết nối (đối chiếu LeRobot 0.6.1 tại `~/lerobot-env`, 21/11/2026):
- LeRobot: `SOFollower.connect` gọi `configure()` trong `with bus.torque_disabled()`: tắt (Torque_Enable 0,
  Lock 0), cấu hình, rồi **bật lại torque** (Torque_Enable 1, Lock 1) cho mọi motor. `SOLeader.configure`
  gọi `disable_torque()` và để **tắt**. Calibrate (nếu cần) cũng tắt torque trước.
- Faibotic: `connect` không ghi gì lên bus (không đổi torque, không `configure_motors`); trạng thái đọc bằng
  `readTorque()`. `configure()` (WP-108, T1.8) là bước riêng, runtime gọi khi vào phiên teleop, ghi dữ liệu,
  rollout và sau `finishCalibration`. Trình tự và giá trị trùng `SOFollower.configure()`/`SOLeader.configure()`
  0.6.1: tắt torque (Torque_Enable 0, Lock 0), `configure_motors` (Return_Delay_Time 0,
  Maximum_Acceleration 254, Acceleration 254, xoá bit 4 của Phase), Operating_Mode 0; follower thêm P/I/D
  16/0/32, gripper Max_Torque_Limit 500, Protection_Current 250, Overload_Torque 25, rồi bật lại torque
  (Torque_Enable 1, Lock 1) kể cả khi bước giữa lỗi. Leader để tắt torque. Ghi vô điều kiện; EEPROM không thử lại.

Khác LeRobot ở `configure()` (danh sách ngoại lệ của T1.8):
- Follower ghi `Goal_Position = Present_Position` (một SYNC_WRITE, soft start) ngay trước khi bật lại torque.
- Không đọc được Present_Position cho soft start thì không bật lại torque, ném lỗi (LeRobot vẫn bật).
- Cả bước giữa và bước bật torque cùng lỗi: ném lỗi của bước giữa (Python ném lỗi của `enable_torque`).
- Mọi lệnh ghi EEPROM (địa chỉ < 40) đi qua `writeEeprom` (WP-109, T1.9): đọc Torque_Enable và Lock; còn
  motor bật torque thì ném `hal.torque_on`, không ghi gì; motor có `Lock ≠ 0` thì ghi `Lock = 0` trước (ngoại lệ
  thứ hai so với Python: `write_calibration` của LeRobot không đụng Lock, nên trên servo vừa cấp nguồn giá trị
  mất khi tắt nguồn); ghi xong đọc lại, lệch thì `hal.calibration_mismatch`. `Lock = 1` chỉ ghi cùng
  `Torque_Enable = 1`. Vết ghi của `configure` và calibrate không đổi (Lock đã bằng 0 sau khi tắt torque).
- Vòng nóng (WP-208, T2.8e): `readState` dùng hạn riêng của plugin (`ArmCapabilities.hotIoTimeoutMs`, SO-101
  12 ms, ước lượng tới khi đo trên kit) và không thử lại; `sendAction` là một SYNC_WRITE không trả lời. LeRobot
  đọc với `num_read_retries` và hạn khoảng 50 ms (vòng Python chặn); ở đây vòng có hạn theo tick, mất gói thì
  tick đó không có số đọc, tick sau đọc lại. Mọi đường khác giữ hạn 50 ms và thử lại như cũ.
- `readCalibration()` chỉ đọc. `useCalibration(c)` dùng `c` để quy đổi khi trùng servo như `is_calibrated`
  (ba trường `range_min`, `range_max`, `homing_offset`, đủ motor), không ghi gì; lệch thì `hal.calibration_mismatch`.
  `validate` báo `hal.not_calibrated` khi khớp không quay đủ vòng còn giới hạn 0–4095.
- `lastStatus()` (WP-210a, PLAN 3.7 điểm 2) đưa lên byte lỗi của gói trạng thái hợp lệ gần nhất từng motor,
  gồm cả gói trả lời `SYNC_READ` của `readState`; `_sync_read` của LeRobot 0.6.1 bỏ qua byte này. Không thêm
  gói nào. `readTemperatures()` là một `SYNC_READ` `Present_Temperature`, chỉ gọi ngoài vòng nóng.
- `setTorque(false)` (WP-210) đi hết mọi motor rồi mới ném lỗi đầu tiên; gói trả lời có bit lỗi (servo đã chạy
  lệnh ghi) không tính là lỗi; mất cổng thì ném ngay. LeRobot `disable_torque` dừng ở motor lỗi đầu tiên, nên
  một servo quá nhiệt chặn việc nhả torque các motor sau nó (lộ ra ở T2.9b). Vết byte khi không lỗi không đổi.

Tắt torque khẩn (`emergencyTorqueOff`, đối chiếu LeRobot 0.6.1 và scservo_sdk tại `~/lerobot-env`, 21/11/2026):
- LeRobot không có đường khẩn. `FeetechMotorsBus.disconnect(disable_torque=True)` (SOFollower gọi theo
  `disable_torque_on_disconnect`, mặc định `True`) gọi `clearPort()`, đặt `is_using = False` để chiếm cổng,
  rồi `disable_torque(num_retry=5)`: từng motor WRITE `Torque_Enable = 0` rồi `Lock = 0`, chờ gói trạng thái.
- Faibotic (WP-207, PLAN 3.5): `disconnect` vẫn làm như trên (thử lại tối đa 3). Đường khẩn nằm trong
  `StsBus.emergencyTorqueOff(ids)`: bật chốt `halted` đồng bộ (mọi lệnh thường và lần thử lại sau đó ném
  `bus.halted`), gửi ngay WRITE `Torque_Enable = 0` tới ID quảng bá 0xFE (servo không trả lời: `txRxPacket` của
  scservo_sdk bỏ chờ khi ID là 0xFE), chờ lần thử đang dở xong (hoặc 2 ms) rồi gửi lại một gói, đọc lại
  Torque_Enable từng motor, còn bật thì WRITE theo ID rồi đọc lại. `FeetechArmDevice.emergencyTorqueOff()` gọi
  mọi bus song song, trả `{ sent, confirmed, unconfirmed }`, không ném. Chốt gỡ bằng `resume()`.
  Không ghi `Lock`. Mọi servo trên bus nhận gói quảng bá, kể cả servo không thuộc tay. Va gói thật, servo có
  tự bật torque khi nhận goal hay không: chưa kiểm, đo ở T7.9.

```sh
pnpm vitest run --project @faibotic/hal
```
