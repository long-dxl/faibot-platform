# Plugin Faibot M1

Faibot M1 v0.5 (cấu hình P-L, robot commit b690e93): hai tay AM-ARM200 6+1 trên cột nâng, 15 khớp (lift; mỗi bên pan,
shoulder, elbow, wrist_flex, wrist_yaw, wrist_roll, gripper), 18 servo Feetech, mỗi khớp một servo, trên ba bus như
`spec.SERVO_BUS`: `left` (BUS_L, ID 1–6 và yaw 21), `right` (BUS_R, ID 7–12 và yaw 22), `base` (BUS_B: bánh xe 13–15,
lift 16). Pan, vai, khuỷu, lift dùng STS3095; còn lại STS3215. Bánh xe khai ở `auxServos`, không phải khớp; lift khoá
mặc định. `busMode: 'bench'` gộp mọi servo vào một bus `main` (bàn thử một cổng như `FeetechBackend` của SDK).
`paired: true` dựng bản ghép đôi P-A lịch sử (servo B ID 17–20 cho vai, khuỷu, giám sát cặp), chỉ để giữ đường mã và
test của bản cũ; robot v0.5 không ghép đôi.

**Chưa chạy trên phần cứng thật.** Mọi test chạy trên bus ảo (`VirtualM1`, `VirtualStsBus`).

## Nguồn số liệu

- Bảng servo, bus, model, quy đổi, Torque_Limit theo nhóm (`spec.TORQUE_LIMIT_PCT`), lift (thanh răng, 43.460 bước/m,
  raw 0 ở đáy, 97 ‰): SDK Python của M1 (`sdk/faibotic/spec.py`, `limits.py`, `backends/feetech.py`) ở commit b690e93
  (`spec.ts`). `tooling/m1-sync.mjs` ghi các số này vào `SOURCE.json` (`specCheck.values`); test `m1-v05.test.ts` so
  từng số.
- Giới hạn mềm, bảng ghép (khuỷu theo vai, cổ tay theo vai-khuỷu, yaw theo gập), tư thế: `joints.gen.ts`, sinh bởi
  `tooling/m1-sync.mjs` từ `joints.json` của repo M1 (commit và sha256 ở `M1_JOINTS_SOURCE`). `limits.ts` chỉ đọc file
  này. Nội suy làm như `web-assets/limits.mjs` của repo M1 (bản sao `test/fixtures/m1/limits.ref.ts`, test so 3000
  điểm mỗi tay tới 1e-12); bảng yaw chưa có trong limits.mjs, so với số in từ `limits.clamp` của SDK.
- v0.5 so với v0.4.5: wrist_flex −77,5..70 độ (trần 87,5 -> 70: đáy vỏ J56 chạm cẳng tay J4 từ 73,4 độ), wrist_yaw
  −81..80 độ và tầm yaw theo gập, lift 0..0,45 m, HOME_ARM khuỷu 102 / cổ tay 68, gốc tay (0,0599; ±0,2375; 0,4137 +
  lift) m. `M1_LIMITS_HARDWARE_READY = false`: chưa dùng trên phần cứng thật tới khi đo motor_missing và giữ tư thế
  trên tay thật (PR riêng, R3).

## Đơn vị ở `ArmDevice`

Khớp quay theo độ, kẹp 0–100 %, lift theo % hành trình (0 = 0 m, 100 = 0,45 m). Bên trong dùng SI như SDK.

## Calibration

File riêng `faibot-m1-calibration/1` (C3 `DeviceCalibrationDoc`), cùng dạng `default_calibration()` của SDK: servo quay
`{zero, sign}`, kẹp `{closed, open}`, lift `{zero, countsPerM, offsetM}`. Quy đổi phía host, không ghi EEPROM. Bốn hàm
calibration kiểu LeRobot trả `hal.calibration_invalid`; `readCalibration` vẫn đọc thanh ghi mọi servo để chẩn đoán.

- Quy trình (`M1Calibrate`): `prepare` (tắt torque mọi servo, `diagnose` kiểm đủ servo đúng ID và model) → `zero`
  (hai tay ở `poses.home` của joints.json, đọc 14 servo quay và 2 kẹp; zero lệch 2048 quá 15° thì từ chối) →
  `gripper_range` (ghi biên độ hai kẹp) → `finishDevice`. Mọi servo được kiểm, servo quay và kẹp được đo; lift và bánh không calibrate,
  lift giữ số mặc định của SDK.
- `useDeviceCalibration` tự kiểm file (định dạng, `robotType`, đủ servo (P-L 15), không servo lạ, số nguyên/hữu hạn trong
  miền, dấu mọi servo bằng dấu mặc định của SDK: servo chính +1, servo B −1) trước khi đọc servo: sai thì `hal.calibration_invalid`, không gói nào ra bus. Đọc
  lại: servo khớp nào đang bật torque thì `hal.torque_on` (tắt torque rồi nạp lại); cặp lệch quá 3° theo file mới thì
  `hal.calibration_mismatch`. Lỗi thì bản đang dùng giữ nguyên.
- Chưa có calibration: `readState`, `sendAction`, `setTorque(true)` ném `hal.not_calibrated`; `commandBounds()` rỗng.

## An toàn

- Kẹp giới hạn mềm, giới hạn ghép khuỷu theo vai và cổ tay theo vai-khuỷu, `safeStep` như SDK; `commandBounds()` là
  giới hạn mềm giao khoảng servo biểu diễn được, không có lift khi khoá. Thiết bị vẫn tự kẹp trong `sendAction`.
- Giám sát cặp ở mỗi `readState`, như `_pair_bad` của SDK: một lần đọc cặp "xấu" khi lệch góc quá 3° hoặc chênh tải
  `|La−Lb| / max(½(|La|+|Lb|), 100 ‰)` quá 20 % (tải servo B đổi về khung khớp); một bộ đếm chung, xấu 3 lần liên tiếp
  thì dừng. Servo của cặp im lặng hoặc báo bit lỗi thì dừng ngay. Dừng = tắt torque cả cặp, đọc lại; chưa tắt được thì
  dừng khẩn cả mọi servo. Chốt lỗi tới
  `clearFault()`; lỗi `hal.pair_mismatch` có `detail.joint`, `diffDeg`, `reason` (`position`, `load`, `silent`,
  `status`).
- `clearFault()` chỉ xoá chốt. `setTorque(true)` đo lại mọi cặp trước khi bật: còn lệch, im lặng hay báo lỗi thì
  `hal.pair_mismatch`, không bật servo nào.
- Bật torque (`setTorque(true)`, và `configure()` là đúng đường này): ghi và đọc lại Torque_Limit vai 316 ‰ (lift
  166 ‰ nếu mở) ở MỌI lần bật vì thanh ghi nằm ở SRAM, tắt ba bánh xe, Goal = Present, Torque_Enable 1, Lock 1 (mỗi
  bước một SYNC_WRITE), đọc lại Torque_Enable và Lock; hỏng giữa chừng (kể cả Torque_Limit lệch) thì tắt cả mọi servo
  (không được thì dừng khẩn) trước khi báo lỗi, không bật lại.
- Vòng nóng rớt một gói đọc (vị trí hoặc tải) thì đọc lại ngay một lần trong cùng tick; lần hai vẫn hỏng mới coi servo
  im lặng và dừng cặp. Lệch SDK có chủ ý, theo hướng giữ an toàn: chỉ thêm một lần đọc trong tick, không nới ngưỡng,
  không bỏ qua tick; nhiễu một gói trên bus không làm dừng cả bốn cặp.
- `M1_LIMITS_HARDWARE_READY = false`: `connect` trên transport không phải bus ảo (`kind !== 'fake'`) bị từ chối
  (`hal.config_mismatch`, `detail.reason = 'limits_not_hardware_verified'`) trước mọi gói.
- Tắt torque, dừng khẩn, ngắt kết nối gồm đủ mọi servo. Không gói nào bật torque bánh xe; lift khoá thì không gói nào
  bật torque hay ghi Goal cho lift, `configure()` không gửi gói nào tới ID 16.

## Chưa kiểm, chưa làm

- **Lift khoá mặc định.** Chế độ bước nhiều vòng (raw 0 ở 0,25 m, ±32000 bước) chưa kiểm trên phần cứng, và SDK còn
  ghi chế độ vị trí cho lift. Chỉ mở bằng `liftVerified: true` trong mã, sau một ADR có số đo trên phần cứng.
- Chưa có `lift_gate` hay công tắc hành trình (SDK cũng chưa có GPIO).
- Tải đọc bằng một SYNC_READ `Present_Load` riêng (8 servo cặp), không gộp vào gói đọc vị trí: `StsBus` chưa có lệnh đọc
  một khối nhiều thanh ghi (6 byte từ địa chỉ 56). Vòng nóng thêm một gói mỗi tick.
- STS3095 chưa có mã model trong bảng: `diagnose` ghi số đọc được, không báo `hal.wrong_model` cho servo vai, khuỷu,
  lift. Model bánh xe (`sts3215`) là giả định của spike, SDK chưa ghi.
- Tư thế chuẩn để đo zero là `poses.home` của joints.json, chưa kiểm trên phần cứng.
