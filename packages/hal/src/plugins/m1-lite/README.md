# Plugin Faibot M1 v0.5 bản gọn: cấu hình servo

Phần đầu của plugin `faibot_m1_lite`: file cấu hình servo và bộ nạp. Lớp thiết bị, I/O bus, calibration, đế và lift
làm sau. **Chưa chạy trên phần cứng thật**; hai file mẫu chưa đối chiếu với robot (`hardwareVerified: false`).

Robot có 16 chiều cố định (docs/M1-LITE-lerobot.md mục 1.2): 12 khớp tay `arm_left_`/`arm_right_` × `shoulder_pan`,
`shoulder_lift`, `elbow_flex`, `wrist_flex`, `wrist_roll`, `gripper`, rồi `x.vel`, `y.vel`, `theta.vel`,
`lift_axis.height_mm`. Tay đơn hay vai/khuỷu ghép đôi chỉ khác ở file cấu hình; tên khớp, feature, hợp đồng, teleop
không đổi.

## Định dạng `faibot-m1-lite-servos/1`

JSON, để SDK Python của robot đọc cùng một file và người lắp ráp sửa không cần biên dịch.

| Trường             | Bắt buộc | Nghĩa                                                                                                                         |
| ------------------ | -------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `format`           | có       | `"faibot-m1-lite-servos/1"`                                                                                                   |
| `name`             | có       | Tên cấu hình (`single`, `paired`…)                                                                                            |
| `hardwareVerified` | có       | `true` chỉ khi bus, ID, model, dấu servo B đã đối chiếu trên robot thật                                                       |
| `note`             | không    | Ghi chú cho người đọc                                                                                                         |
| `buses`            | có       | Tên bus (ít nhất một; chữ thường, số, gạch dưới). Mỗi bus là một cổng serial                                                  |
| `arm`              | có       | Đủ 12 khớp tay. Mỗi khớp `{ "a": servo, "b"?: servo + "sign" }`                                                               |
| `wheels`           | có       | `base_left_wheel`, `base_back_wheel`, `base_right_wheel` (tên motor đế của LeKiwi)                                            |
| `lift`             | có       | Servo lift                                                                                                                    |
| `pairMonitor`      | không    | `maxPosDiffDeg`, `faultCycles`, `maxLoadDiffRatio`, `loadFloorPermille`; thiếu thì lấy mặc định SDK 3°, 3 chu kỳ, 20 %, 100 ‰ |

Servo là `{ "bus", "id", "model" }`; servo B thêm `"sign"`: `1` cùng chiều A, `-1` ngược chiều (lắp đối xứng).

Bộ nạp (`loadM1LiteLayout`, `parseM1LiteLayout`) từ chối cả file, gom mọi lỗi kèm mã `layout.*`, đường dẫn trong
file và câu tiếng Việt, khi: khoá lạ hay thiếu; bus rỗng, trùng, sai mẫu, không khai, hay khai mà không dùng; ID ngoài
0–252 hay trùng trên cùng bus (tính cả servo B, bánh, lift); model ngoài `sts3215`, `sts3250`, `sts3095`; thiếu hay
thừa khớp, bánh; servo B ngoài `shoulder_lift`, `elbow_flex`, khác bus hay model với A, dấu khác ±1; ngưỡng cặp
không hữu hạn, không dương, dưới sàn (0,5°, 1 chu kỳ, 0,05, 10 ‰: dưới đó giám sát dừng cặp vì nhiễu) hay vượt
trần (10°, 30 chu kỳ, 1, 1000 ‰).

Servo B phải cùng bus với A để lệnh và đọc của cặp đi trong một gói sync; cùng model để so lệch và chênh tải có nghĩa.

## Mẫu

- `layouts/single.json` (**mặc định**, nạp khi không chỉ định file: `resolveM1LiteLayout()`; chốt servo đơn
  ngày 23/11/2026): tay AM-ARM200 nguyên (STS3095 ở pan, vai, khuỷu; STS3215 ở cổ tay, kẹp). Bus và ID theo
  AlohaMini (câu R-3): bus `left` là tay trái ID 1–4, 6, 7, bánh 8–10, lift 11; bus `right` là tay phải ID 1–4, 6, 7.
  ID 5 bỏ trống vì là `wrist_yaw` của AlohaMini, đã khoá cơ khí ở bản 5+1.
- `layouts/paired.json`: như trên, thêm servo B STS3095 ID 12 (vai nâng) và 13 (khuỷu) trên bus của mỗi tay, `sign`
  -1. Tuỳ chọn đã qua test bộ nạp, **không phải cấu hình bán**; giữ để đổi sang ghép đôi chỉ cần sửa file.

## Suy ra từ cấu hình

- `m1LiteBusIds`: mọi ID vật lý theo bus, cho gói tắt torque quảng bá lúc dừng khẩn.
- `m1LiteCalibrationServos`: mục trong file calibration LeRobot: servo A mang tên khớp, servo B `<khớp>_b`, 3 bánh;
  lift không có (về gốc mỗi phiên).
- `m1LitePairs`: các cặp cho giám sát lệch và chênh tải.
- `m1LiteFeatureNames`: theo chế độ (16 hay 12), không phụ thuộc servo đơn hay ghép đôi.

## Model servo

`sts3215` (777) và `sts3250` (2825) theo bảng LeRobot 0.6.1. `sts3095` (2569, 4096 bước) chỉ có trong bảng của plugin,
lấy từ fork lerobot_alohamini `d78dd5c`, chưa đọc trên servo thật (câu R-7); không thêm vào `v0_6_1/tables.ts` vì bảng
đó phải trùng LeRobot.

## Hai chế độ robot (docs/M1-LITE-lerobot.md mục 1.3)

`createM1LitePlugin({ mode })`, mặc định `di_dong`. Cả hai chế độ đọc **cùng một file** (`single` hay `paired`): một
bộ calibration tay, bộ kiểm TS và Python giữ trùng mã lỗi.

|                                                            | `tram_ban` (trạm bàn)                     | `di_dong` (robot di động) |
| ---------------------------------------------------------- | ----------------------------------------- | ------------------------- |
| `ArmPlugin.type` (robot_type dataset, thư mục calibration) | `faibot_m1_lite_tram_ban`                 | `faibot_m1_lite`          |
| Khớp                                                       | 12 khớp tay (`M1_LITE_TRAM_BAN_FEATURES`) | 16 (`M1_LITE_FEATURES`)   |
| Servo dùng                                                 | phần `arm` (`m1LiteArmOnly`)              | mọi servo trong file      |
| Tuỳ chọn `base`, `lift`                                    | ném `TypeError`                           | như cũ                    |

Ở trạm bàn thiết bị không đọc, ghi hay đồng bộ tới ID bánh/lift; dừng khẩn vẫn là gói quảng bá 254 trên mọi bus, đọc
lại chỉ các ID tay. Lúc kết nối, cả hai chế độ PING ID bánh và lift của file (gói duy nhất tới các ID đó ở trạm bàn):
`di_dong` không thấy cái nào → `hal.config_mismatch` với `detail.suggested_mode = 'tram_ban'`; `tram_ban` thấy bất kỳ →
`suggested_mode = 'di_dong'`; `di_dong` thấy một phần → `hal.config_mismatch` không có `suggested_mode` (kiểm dây,
nguồn). `detail.found`, `detail.missing`: tên servo, phân cách bởi dấu phẩy; `detail.reason = 'm1_lite_mode_mismatch'`.
Plugin không tự đổi chế độ.

## Giới hạn mềm và tài sản P-L

`joints.gen.ts` sinh bởi `node tooling/m1lite-sync.mjs <repo robot> --commit <sha>` từ `web-assets/joints.json` của
repo robot (ghim commit, sha256 từng file, đối chiếu `spec.py`, sinh lại trùng byte: test ML.2 ở
`tooling/test/m1lite-assets.test.ts`). Lệnh cũng chép `m1-lite.glb`, `LICENSE`, `NOTICE` vào
`packages/sim/assets/m1-lite/`. Số trong file sinh theo hệ SDK (độ quanh tư thế 0 của SDK); `spec.ts` đổi sang độ
LeRobot qua `M1_LITE_SDK_TO_LEROBOT` thành `M1_LITE_ARM_LIMITS` (chỗ duy nhất plugin đọc giới hạn tay),
`M1_LITE_POSES`, `M1_LITE_LIFT_TRAVEL_MM`, và kẹp ghép `m1LiteClampArm` (trùng `limits.mjs` robot, test 3000 điểm).

Mọi lệnh tay ở cả hai chế độ đi qua `m1LiteClampArm` trong `sendAction`: kẹp từng khớp, kẹp ghép theo đích đã gửi
hay góc đọc gần nhất của khớp thiếu, rồi giao biên calibration; vượt thì kẹp vào giới hạn (`lastClamped`), không ném
giữa vòng. Chưa biết vai (hay khuỷu) thì khớp phụ thuộc bị bỏ (`lastRejected`). Tư thế `rest` của joints.json (vai 30°,
khuỷu 100°) vượt trần ghép (87°): plugin không dùng, lệnh tới đó bị kẹp về 87°.

### Kéo về từ ngoài trần ghép

Tay đang tắt torque có thể đứng vượt trần ghép (người cầm, hay nằm ở tư thế `rest`). Nếu cứ bật, lệnh đầu tiên kẹp
khuỷu từ 100° về 87° trong một bước, servo chạy ở Acceleration 254: giật mạnh đúng vùng va chạm mà trần ghép sinh ra để
tránh. Hai phương án đã xét:

1. **Giới hạn bước kéo về mỗi vòng.** Khuỷu chỉ hạ vài độ mỗi vòng tới trần. Muốn không làm vi phạm nặng thêm thì
   trong lúc kéo về phải giữ vai (vai lên làm trần hạ nhanh hơn khuỷu kịp xuống) và cổ tay theo khuỷu: thiết bị tự
   chạy một đoạn đường đi mà người dùng không ra lệnh, giữ trạng thái "đang kéo về" qua nhiều vòng, đè lên lệnh
   teleop và policy. Nhiều trạng thái, khó chứng minh fail closed, và vẫn là chuyển động tự phát khi vừa bật torque.
2. **`setTorque(true)` từ chối bật khi tay ngoài trần ghép.** Như giới hạn mềm: đo góc đọc so với kẹp ghép, vượt quá
   `softLimitTolDeg` (mặc định 1°) thì ném `hal.out_of_soft_limits` với `detail.reason = 'm1_lite_coupled_limit'`,
   `detail.motor` (khớp vượt), `valueDeg`, `limitDeg`, `detail.hint` (câu tiếng Việt cho Studio: duỗi khớp nào, xuống
   dưới bao nhiêu độ). Không servo nào bật; `configure` (bật torque ở cuối) cũng dừng ở đây.

**Chọn phương án 2.** Không thêm trạng thái vào vòng nóng; bất biến "đích luôn trong vùng ghép" đúng ngay từ lúc bật,
nên bước kéo về lớn nhất là `softLimitTolDeg`; lỗi chỉ ném ở `setTorque`/`configure`, không bao giờ giữa vòng teleop
(`sendAction` vẫn chỉ kẹp, không ném). Cái giá: người dùng phải đỡ tay về trong vùng ghép rồi bật lại, giống hệt luồng
đã có cho giới hạn mềm, Studio đã có thông báo cho mã này.

Đích đã gửi (`armGoal`, nền kẹp ghép cho khớp thiếu trong lệnh) bị quên mỗi khi tay thôi giữ lực: tắt torque, bật lại,
dừng khẩn, lỗi chốt, ngắt. Sau đó nền là góc đọc mới, không phải đích cũ trước khi người dùng cầm tay đi chỗ khác.

Còn tạm, nên `M1_LITE_LIMITS_PROVISIONAL = true` và `M1_LITE_HARDWARE_READY = false`:
- giới hạn P-L vẫn lấy của P-A (DK-N38 của robot);
- bảng quy đổi giả định tư thế calibrate = tư thế 0 SDK, cùng chiều (câu R-8);
- lift có hành trình 0–450 mm nhưng mặc định vẫn khoá.

Kẹp là kẹp gốc AM-ARM200 (commit robot 4aaaa56): một hàm quay, 0 % hai ngón chạm, 100 % mở 64° (`openRad`), đầu ngón
cách 97,3 mm (`maxTipGapM`); TCP lệch 10,1 mm về phía ngón cố định. Lưới 3D của M1 bản gọn không nằm trong
bản công khai của repo này.

## Lift kẹt hay chạm cữ giữa phiên (EC.P.18)

- Phát hiện trong `readState` khi lift đã về gốc: bit OVERLOAD của lift (`bus.stall`, `detail.reason = 'lift_overload'`),
  hoặc lift có lệnh mà không đi liên tục `M1_LITE_LIFT_STALL_MS` (`lift_stall`). Servo thật chỉ bật OVERLOAD sau
  `Protection_Time` (cỡ 1 s), nên đường "có lệnh mà không đi" mới giữ được hạn phát hiện 200 ms.
- Ngưỡng trong `spec.ts` (100 ms, 2 mm/s, 25 %, 1 mm/s, chờ 100 ms sau khi lệnh đổi chiều) là **số tạm**, phải đo lại trên
  lift thật: gia tốc thật, tốc độ chậm nhất lift còn chạy, độ trễ servo.
- Khi chốt: Goal_Velocity lift 0 và **giữ torque lift**; bánh về 0. Lý do: chưa biết cơ cấu lift có tự hãm không
  (câu R-1); tắt torque có thể làm lift rơi. Chỉ khi plugin khai `lift.selfLocking: true` mới tắt torque lift.
- Sau đó runtime vào `fault`, tay giữ lực `faultHoldMs` rồi tắt torque cả thiết bị, gồm lift: đường tắt chung này
  vẫn phụ thuộc R-1 như dừng khẩn. Cờ phần cứng chưa bật được cho tới khi R-1 có câu trả lời.

