# @faibotic/runtime

Vòng điều khiển 30 Hz, máy trạng thái phiên, mutex thiết bị, lớp an toàn. Chạy trong control.worker;
cài `RuntimeApi` (C5 v0.1).

```sh
pnpm i
pnpm vitest run --project @faibotic/runtime
pnpm lint
```

## Thành phần

| File | Việc |
|---|---|
| `src/clock.ts` | `Clock`: `PerformanceClock` (worker, có tuỳ chọn chờ bận) và `VirtualClock` (test tất định, có trễ timer giả và `stall` giả máy ngủ). Mốc qua ranh giới worker: `timeOrigin + now()` |
| `src/scheduler.ts` | `TickLoop`: hạn tuyệt đối `t0 + k·P`; trễ ≥ 1 chu kỳ thì bỏ hạn đã lỡ, chờ điểm lưới kế tiếp; đo jitter (p95 của \|khoảng cách − P\|), tick trễ hạn; báo bị bóp nhịp khi hai tick cách nhau > 3P hoặc jitter p95 cửa sổ 1 s > 5 ms |
| `src/session.ts` | Máy trạng thái idle/calibrate/teleop/record/rollout/estopping/estopped/fault |
| `src/mutex.ts` | Mutex mỗi tay; vòng lặp dùng `tryRun` (bus còn bận thì bỏ lượt, không dồn lệnh) |
| `src/control.ts` | Một tick: đọc leader và follower song song, ghép `JointMap`, qua lớp an toàn, ghi follower; mỗi thao tác bus có thời hạn (mặc định 0,45P) |
| `src/runtime.ts` | `Runtime implements RuntimeApi`: kết nối, phiên, dừng khẩn, luồng calibrate có bản chụp |
| `src/rollout/` | Rollout bằng policy (WP-504): `ActionQueue` (hàng đợi action duy nhất, ngữ nghĩa thời gian C11), `PolicyRollout` (`ActionSource` của vòng, xin cụm nền) |
| `src/record/controller.ts` | Phía runtime của cổng ghi (C5 record): pha ghi, lệnh có `seq` chờ `ack`, mốc `tick` và `sample` mỗi tick, nhịp sống recorder, sự kiện `runtime.record` |
| `src/testing/` | `@faibotic/runtime/testing`: `createRecordLinkPair`, `FakeRecorder` (recorder giả sau cổng ghi) cho test của lane khác |
| `src/safety/` | Kẹp biên theo calibration, giới hạn bước mỗi tick, watchdog 200 ms, dừng khẩn |

## Quy ước

- **Giới hạn bước:** mặc định 5 đơn vị/tick (lý do ở `DEFAULT_MAX_RELATIVE_TARGET`); `null` chỉ khi người dùng đặt. goal mới nằm trong `goal_trước ± m` (bước giữa hai lệnh liên tiếp ≤ m kể cả khi mất gói đọc) và, khi đọc được vị trí `p`, trong `p ± 3·m` (`PRESENT_WINDOW_STEPS`; `ensure_safe_goal_position` dùng `p ± m`, nhưng servo bám goal có trễ nên cửa sổ hẹp như vậy ghìm follower dưới trần bước, lý do ở hằng số). Kẹp biên làm sau cùng và luôn thắng.
- **Biên:** tính bằng `Normalizer` từ `[range_min + 0.5, range_max]` thô, để `int()` khi quy đổi ngược không ra `range_min − 1`.
- **Watchdog:** nuôi khi một lệnh tới được follower. Trip sớm để việc giữ vị trí xong trước mốc 200 ms. Trip thì gửi lệnh giữ vị trí (goal = vị trí hiện tại) nếu follower còn với tới, báo `runtime.watchdog`, vào `fault`. Torque không tắt (tay sẽ rơi); dừng khẩn mới tắt torque.
- **Hạn giữ khi fault** (`RuntimeOptions.faultHoldMs`, mặc định 3000 ms): sau watchdog hoặc mất thiết bị, follower giữ vị trí với torque bật. Lỗi `fault` (cả sự kiện `runtime.state` lẫn `runtime.error`) có `detail.holdMs` và `detail.holdUntil` (mốc `timeOrigin + now`, ms) để UI đếm ngược. Hết hạn mà chưa `reset` thì runtime tắt torque follower và báo `runtime.watchdog` với `detail.holdExpired`; tay sẽ rơi theo trọng lực nếu không được đỡ. Phiên vẫn ở `fault`, người dùng phải `reset`; `reset` hoặc dừng khẩn trước hạn thì huỷ việc tắt torque này. Runtime chưa hạ torque từ từ được vì C4 chưa có lệnh giới hạn lực.

  > **Cảnh báo cho người dùng:** đặt tay về vị trí an toàn trước khi hết thời gian giữ.
- **Dừng khẩn** (PLAN 3.5 mục 3, 3.6 mục 1; T2.6): `estop()` gọi C4 `emergencyTorqueOff()` của mọi tay ngay trong lượt gọi (chốt `bus.halted` bật trước `await` đầu), không chờ mutex, rồi vào `estopping` (mọi lệnh khác bị từ chối bằng `runtime.invalid_state`). Hạn cả lượt 400 ms (`estopTimeoutMs`); quá hạn tính là chưa xác nhận. Gọi lại khi đang dừng: gửi thêm gói khẩn, dùng chung kết quả. `bus.halted` từ thao tác bị cắt ngang không thành lỗi hay watchdog; dừng khẩn trong hạn giữ sau fault huỷ hạn giữ. Mọi thao tác thiết bị ngoài vòng lặp có hạn `opTimeoutMs` (2000 ms).
- **Dừng khẩn không trọn:** chỉ vào `estopped` khi báo cáo của mọi tay `confirmed`. Còn tay chưa xác nhận thì vào `fault` với `runtime.estop_incomplete` (`detail.roles`, `detail.motors` dạng `vai.motor`, `detail.sent`, `detail.action = 'unplug_power'`), không qua `estopped`: UI cảnh báo đỏ, hướng dẫn rút nguồn servo.
- **Tay chưa xác nhận tắt bị ngắt:** runtime giữ tay đó trong danh sách chưa xác nhận (`unconfirmedOff`), độc lập với `armInfo`: dừng khẩn lại không vào `estopped`, `reset` giữ `fault` (`detail.disconnected` nêu tay đã ngắt). Chỉ gỡ khi báo cáo dừng khẩn của tay đó xác nhận; kết nối lại lúc phiên còn chốt thì runtime gọi đường khẩn của tay vừa vào và báo cáo đó quyết định (lần `readTorque()` lúc connect không đủ). Giới hạn: danh sách theo **vai** (`leader`, `follower`), không theo thiết bị, vì C4 chưa có định danh thiết bị (ID servo 1–6 trùng nhau giữa các tay SO-101, WebSerial không cho số serial). Cắm một tay khác vào vai đó mà đường khẩn xác nhận tắt cũng gỡ cờ, dù tay cũ có thể vẫn đang giữ lực ở chỗ khác: người dùng phải rút nguồn tay cũ như banner hướng dẫn.
- **Connect đang dở lúc dừng khẩn:** tay vào `arms` sau khi lượt dừng khẩn đã gửi gói khẩn thì được gọi đường khẩn ngay khi connect xong (cùng chốt `bus.halted`, gỡ lúc `reset`); chưa xác nhận thì `fault` với `runtime.estop_incomplete`. Lượt dừng khẩn giữ `estopping` tới khi các connect đang dở xong (hạn `estopTimeoutMs`, quá hạn thì tay đang connect tính là chưa xác nhận, `sent = false`, vào `fault`), nên không bao giờ phát `estopped` khi còn tay chưa xác nhận tắt, kể cả tay đang connect.
- **Reset sau dừng khẩn:** gọi lại `emergencyTorqueOff()`; mọi tay xác nhận thì mới `resume()` (gỡ chốt), ghi lại bản chụp calibrate nếu đang dở (T1.7), rồi về `idle`. Chưa xác nhận: giữ chốt, ở `fault`, ném `runtime.estop_incomplete`. Trong lúc chốt, lệnh thường (kể cả `readTorque`) bị từ chối bằng `bus.halted`.
- **Nguồn lệnh treo:** hỏi policy có hạn `sourceTimeoutMs`; watchdog có timer riêng, nên vòng tick treo vẫn vào `fault` trong 200 ms.
- **Hạn nóng và watchdog** (WP-208): hạn nóng lấy từ `ArmCapabilities.hotIoTimeoutMs` của plugin (SO-101: 12 ms; hai tay khác loại thì lấy hạn dài hơn). Thao tác bus trong tick có hạn `hotIoTimeoutMs + 3` ms; mốc trip sớm của watchdog là `chu kỳ + 2 × hotIoTimeoutMs`, nên ở 30 Hz chịu được 3 tick liền không có lệnh. Mở phiên hoặc `setSafety` giữa phiên từ chối bằng `runtime.invalid_argument` khi chu kỳ < hạn nóng + 4 ms hoặc watchdog < 5 chu kỳ + 2 × hạn nóng. Biên 3 ms nhỏ hơn độ trễ timer xấu nhất của worker (4 ms) nên thỉnh thoảng một gói mất ở follower cũng làm hụt tick đó (vẫn ≤ 1 tick mỗi gói mất).
- **Mất thiết bị** (`bus.disconnected`, `bus.port_closed`): trip ngay, không chờ watchdog.
- **Mất phản hồi follower** (servo im lặng, đứt dây tới một servo, rác liên tục): lệnh vẫn gửi được nhưng không lần đọc
  follower nào thành công trong hạn watchdog thì trip giữ vị trí (goal cuối), báo mã của lần đọc
  hỏng gần nhất (thường `bus.timeout`, `detail.missing` là ID im lặng) kèm `detail.reason = 'no_feedback'`, rồi tắt
  lực sau `faultHoldMs` (EC.P.14). Hạn phản hồi dùng chung `SafetyConfig.watchdogMs` với watchdog lệnh (mặc định 200 ms,
  đổi qua `setSafety` thì đổi cả hai) và cùng mốc trip sớm (`chu kỳ + 2 × hotIoTimeoutMs`).
- **Quá nhiệt và byte lỗi servo** (WP-210, PLAN 3.7 điểm 2, T2.9; `src/safety/servo.ts`): sau mỗi `readState`
  thành công, cùng lượt mutex, runtime lấy `lastStatus()` (byte lỗi của chính gói trả lời `SYNC_READ`, 0 gói
  thêm). Tick mất gói không cộng và không xoá bộ đếm. Ngưỡng tạm, chưa đo trên servo thật (chỉ chứng minh trên bus ảo; đo ở WP-701):

  | Hằng | Giá trị | Hành vi |
  |---|---|---|
  | `SERVO_WARN_READS` | 3 lần đọc liền có bit | `runtime.servo` `active: true` (mọi bit, cả hai tay); phiên chạy tiếp |
  | `SERVO_CLEAR_READS` | 3 lần đọc liền không bit | `runtime.servo` `active: false` |
  | `SERVO_TRIP_MS`, `SERVO_TRIP_MIN_READS` | bit OVERHEAT hay OVERLOAD giữ 200 ms (tính từ lần đọc sạch cuối, trip sớm một nhịp như watchdog), ≥ 3 lần đọc liền có bit | chỉ follower: trip `bus.overheat` hay `bus.stall` (`detail`: role, motor, sinceMs, reads); một gói đơn lẻ không bao giờ gây fault |
  | (VOLTAGE) | điện áp tụt | chỉ cảnh báo `bus.low_voltage`, phiên chạy tiếp (EC.P.17) |
  | `ArmCapabilities.stallWarnOnly` | motor plugin khai (SO-101, M1 bản gọn: kẹp) | OVERLOAD chỉ cảnh báo `bus.stall` (kẹp giữ vật chặt); quá nhiệt ở kẹp vẫn trip (EC.P.15, EC.P.16) |
  | `ENTRY_WARN_C` | 60 °C lúc vào phiên | `runtime.servo` kèm `temperatureC`, vẫn vào phiên |
  | `ENTRY_LIMIT_C` | 70 °C hoặc bit OVERHEAT lúc vào phiên | từ chối `bus.overheat`, không `configure`, không bật torque |

  Mã theo bit: OVERHEAT → `bus.overheat`, VOLTAGE → `bus.low_voltage`, OVERLOAD → `bus.stall`, ANGLE/OVERELE →
  `bus.servo_status`. OVERHEAT và OVERLOAD (khớp tay kẹt, quá tải) gây fault ở follower (chốt 24/11/2026: giữ
  ≥ 200 ms); VOLTAGE, ANGLE, OVERELE chỉ cảnh báo. Thứ tự khi trip: (1) một SYNC_WRITE giữ vị trí
  (goal = vị trí vừa đọc, qua lớp an toàn), (2) vào `fault` (`detail.holdMs`, `holdUntil`), episode đang ghi bị
  bỏ, (3) torque giữ nguyên `faultHoldMs` (3000 ms), (4) tắt torque follower, đọc lại `readTorque()`: đã tắt thì báo
  `runtime.watchdog` `holdExpired`; còn bật hoặc không đọc được thì báo kèm `action: 'unplug_power'`, `torqueOn`. Leader quá nhiệt chỉ cảnh báo (leader không giữ lực). Kiểm lúc vào phiên đọc cả hai tay của
  phiên (`readTemperatures`, một `SYNC_READ` mỗi tay, trước `configure`) và từ chối nếu tay nào quá nhiệt.
  Cảnh báo lúc vào phiên là bản chụp một lần, không có `active: false` đi kèm.
- **Bị bóp nhịp:** đang `record` thì bỏ episode (`episode.discard` kèm lý do), về `teleop`, báo `runtime.throttled`; đang teleop thì chỉ báo (tối đa 1 lần/giây). Bước nhảy lớn hơn watchdog thì watchdog cũng trip.
- **Ghi dataset** (C5 record, PLAN 3.7 điểm 1; WP-209): runtime là chủ phiên, recorder.worker nhận lệnh qua cổng ghi
  (`RuntimeDeps.recordLink`, một `MessagePort` nối thẳng hai worker). `DatasetMeta` dựng ở điểm ghép
  (`worker/meta.ts`, như `lerobot-record`: `action`, `observation.state`, `observation.images.<camera>`,
  `robot_type = so_follower`). Mỗi tick lúc `record`: mốc `tick` gửi ở đầu tick trước mọi IO bus, đúng một
  `sample` ở cuối tick (không thêm `await` nào vào tick). Mất gói đọc follower: state dùng lại số đọc trước
  (`held` bit 1); không có lệnh mới: action là goal cuối đã gửi (bit 2). Quá 3 tick liền có `held` thì bỏ
  episode bằng `dataset.realtime` (`detail.kind = 'gap'`). Recorder không xác nhận `open` trong 5 s, hoặc im
  quá 1 s lúc ghi hay chờ xác nhận: `runtime.recorder_unavailable`, pha về `closed`. `runtime.record` phát khi
  pha đổi, khi bỏ episode, và ≤ 2 Hz lúc `recording`/`saving`.

  | Từ | Lệnh hoặc sự kiện | Tới | Ghi chú |
  |---|---|---|---|
  | `idle`, `teleop` | `openDataset` | (không đổi) | pha `closed` → `ready`; `resume: true` bị từ chối |
  | `teleop` | `startRecord` | `record` | pha `recording`; từ `idle`: `runtime.invalid_state`; đang `saving`: `runtime.busy`; `fps` lệch: `runtime.invalid_argument` |
  | `record` | `stopRecord` | `teleop` | ngay; pha `saving` tới khi recorder xác nhận |
  | `record` | `discardEpisode` | `teleop` | không lưu; episode sau dùng lại chỉ số |
  | `record` | bóp nhịp, `gap`, recorder `abort` hoặc im | `teleop` kèm `error` | episode bị bỏ, teleop chạy tiếp |
  | `record` | `stop()` | `idle` | chốt episode như `stopRecord`, lưu nền |
  | `record` | `estop`, fault | `estopping`, `fault` | episode bị bỏ |
  | `idle`, `teleop` | `finalizeDataset` | (không đổi) | pha → `closed`; đang `saving`: `runtime.busy` |
- **Rollout bằng policy** (WP-504, `src/rollout/`; T5.2): `startPolicyRollout({ policy, images?, task?, fps?, ... })`
  nhận một `PolicyRuntime` (C11: `PolicyLinkRuntime` tới policy.worker, `RemotePolicyRuntime`, hoặc
  `FakePolicyRuntime`). Nạp policy ngoài khoá phiên, kiểm chữ ký trước khi chạm thiết bị (`actionNames` và
  `stateNames` phải là khớp của follower, `fps` trùng, có nguồn ảnh khi policy cần camera, có `task` khi
  `needsTask`), `reset` policy, rồi vào `rollout` qua đúng đường của `startTeleop` (kiểm nhiệt, `configure`,
  điểm tựa giới hạn bước). `PolicyRollout` chỉ là `ActionSource` của vòng: mỗi tick lấy đúng một action từ
  hàng đợi (đồng bộ, không chờ policy) rồi lệnh đi qua lớp an toàn như lệnh từ leader (giới hạn bước, kẹp
  biên, watchdog, quá nhiệt, dừng khẩn). Không có đường nào từ policy ghi thẳng xuống thiết bị.

  | Việc | Hành vi |
  |---|---|
  | Hàng đợi | Một hàng đợi duy nhất (`ActionQueue`). Bước i của cụm ứng với tick `chunk.tick + i`; tick tính theo thời gian từ tick đầu, nên tick vòng bị bỏ thì bước tương ứng cũng bị bỏ. Cụm mới ghi đè phần còn lại từ tick đầu chưa thực thi; cụm có NaN/vô cực hoặc sai chiều bị từ chối |
  | Xin cụm | Nền, một lần một lúc, khi số bước còn lại ≤ `lowWaterSteps` (tự tính: `max(chunkSize − nActionSteps, ceil(trễ lớn nhất 10 lần gần đây / chu kỳ) + 2)`). Ảnh lấy từ `images` lúc xin cụm, không phải mỗi tick |
  | Chờ cụm đầu | Giữ vị trí follower đọc ở tick đầu (lệnh vẫn qua lớp an toàn), tối đa `firstChunkTimeoutMs` (3000 ms), quá thì `fault` `policy.timeout` |
  | Hàng đợi cạn | Tick đó không có lệnh mới; servo giữ goal cuối; watchdog (200 ms) đưa vào `fault` `runtime.watchdog`, rồi hạn giữ như mọi fault |
  | Policy lỗi | Hạn mỗi lần xin cụm `inferTimeoutMs` (1000 ms, huỷ bằng `signal`, qua cổng là `cancel`). Lỗi 3 lần liền, hoặc lỗi không làm lại được (`policy.disconnected`, `disposed`, `not_loaded`, `unsupported_model`, `shape_mismatch`, `webgpu_unavailable`), thì tick sau vào `fault` với đúng mã `policy.*`. Sau mỗi lỗi chờ 2 chu kỳ mới xin lại. `policy.busy` ngay sau khi rollout tự huỷ một lần quá hạn (policy.worker còn chạy nốt lần đó, ORT không ngắt giữa chừng) không tính là lỗi (`busyAfterCancel`); policy bận mãi thì hàng đợi cạn và watchdog vẫn đưa vào `fault` |
  | Lỗi ảnh camera | Nguồn ảnh báo lỗi (mã `camera.*` giữ nguyên, lỗi khác đổi thành `camera.disconnected` kèm `detail.cause`), ảnh bị cổng camera từ chối, hoặc lần xin cụm quá `inferTimeoutMs` lúc còn chờ ảnh (`camera.disconnected`, `reason: timeout`): mất cảm biến, tick sau vào `fault` ngay lần đầu, bỏ hàng đợi, không chạy tiếp bước đã suy luận (dừng loại 1, IEC 60204-1). Ảnh chỉ được lấy lúc xin cụm, nên camera mất hoặc đóng băng giữa hai lần xin chỉ được phát hiện ở lần xin kế tiếp: cận trên là thời gian chạy hết phần cụm trên mức `lowWaterSteps` (vd. cụm 100 bước ở 30 Hz ≈ 3,3 s), cộng `inferTimeoutMs` nếu camera treo hẳn. Các bước trong khoảng đó suy từ ảnh đúng trước lúc lỗi và vẫn qua lớp an toàn, watchdog, estop; rollout cần người ngồi cạnh nút dừng khẩn; trước khi dùng không giám sát phải xét giảm cỡ cụm hoặc kiểm camera định kỳ |
  | Rời `rollout` | Dừng, fault, dừng khẩn: lượt đóng (huỷ suy luận đang chạy, bỏ hàng đợi). `getRollout()` vẫn trả số của lượt vừa xong |

  Các số mặc định là ngưỡng tạm, chưa đo trên kit. `getRollout()` trả `RolloutStatus` (pha, hàng đợi hiện tại
  và nhỏ nhất, số tick cạn, số cụm, bước bỏ, lỗi cuối, p95 thời gian xin cụm) cho màn Chạy và T5.2.
- **Calibration đang dùng** (PLAN 3.6 mục 2): `connect` không chọn calibration. `useCalibration({ role, calibration })` (chưa có trong C5, xem dưới) gọi C4 `useCalibration`: trùng servo ở `range_min`, `range_max`, `homing_offset` thì dùng, lệch thì `hal.calibration_mismatch`, không ghi gì. `applyCalibration` và `finishCalibration` cũng đặt calibration đang dùng. `readCalibration` chỉ đọc. Biên kẹp suy từ calibration đang dùng, không đọc lại servo. `ArmInfo.calibrated` nghĩa là đã có calibration đang dùng. Mở phiên khi một tay chưa có: `hal.not_calibrated`. `applyCalibration` khi còn motor bật torque: chuyển tiếp `hal.torque_on`.
- **Cấu hình servo** (PLAN 3.6 mục 5.6): `connect` không ghi gì. Vào `teleop`, `rollout` và sau `finishCalibration`, runtime gọi C4 `configure()` của các tay trong phiên (rollout: chỉ follower). Follower bật torque bằng soft start ngay trong `configure` (Goal = Present trước Torque_Enable), leader để tắt; runtime không bật thêm. Điểm tựa giới hạn bước đọc sau `configure`, nên lệnh đầu cách vị trí đang giữ không quá một bước. Ghi dữ liệu (`startRecord`) chạy trong phiên `teleop` đã cấu hình nên không gọi lại. `configure` lỗi ở bất kỳ tay nào thì không mở phiên, nhả torque từng tay ngay khi tay đó lỗi hoặc cấu hình xong (HAL của follower bật lại torque như `finally` của LeRobot; runtime nhả như `disconnect` sau lỗi của LeRobot), đọc lại torque cho `ArmInfo` và ném mã lỗi của HAL (`bus.*`). Nhả lỗi hoặc đọc lại vẫn bật, không đọc được (mất kết nối, bus treo): vào `fault` với `runtime.estop_incomplete` (`detail.action = 'unplug_power'`, `detail.cause` là mã lỗi của `configure`), như dừng khẩn không trọn. Vì torque bị nhả, follower có thể rơi theo trọng lực: đặt tay ở tư thế thấp hoặc đỡ tay trước khi vào phiên; lỗi sau `finishCalibration` chỉ báo `runtime.error`, kết quả calibrate vẫn trả về.
- **Calibrate:** bước đầu chỉ chạy khi `idle`; HAL chụp và ghi calibration. `finishCalibration` chỉ gọi `procedure.finish` (không ghi lần hai). Huỷ, lỗi, dừng khẩn, ngắt kết nối thì gọi `procedure.cancel`; `cancel` lỗi thì vào `fault`. `runtime.calibration.range` ≤ 30 Hz kèm một sự kiện cuối. Bước `record_range` giữ mutex của tay suốt lúc ghi; `stopRecording` không qua mutex (chỉ báo dừng).

## C5 rollout (`RuntimeRolloutApi`, PLAN 3.12)

`Runtime` cài `RuntimeRolloutApi` (UI gọi qua RPC cùng kênh `RuntimeApi`) và `RolloutHostApi` (điểm ghép
control.worker gọi thẳng). Runtime không nhập `@faibotic/policy`: control.worker trao opener của cổng policy.

| Phương thức | Hành vi |
|---|---|
| `loadPolicy({ repo, revision })` | Chỉ `idle`. `revision` không phải 40 hex, `repo` sai dạng: `runtime.invalid_argument`. Chưa có opener: `policy.not_loaded`. Đang nạp, hoặc đã nạp model khác: `policy.busy`; cùng repo và commit: trả trạng thái cũ. Không giữ khoá phiên, không chạm thiết bị; `estop()` không chờ. Chữ ký khai ảnh vượt `MAX_IMAGE_BYTES` (1920×1080×3, ngưỡng tạm): `policy.unsupported_model` (`reason: image_too_large`). Nạp lỗi: pha `failed`, bộ chuyển được gỡ (`release`), cổng còn dùng lại được |
| `unloadPolicy()` | Đang `rollout`: `runtime.busy`. Huỷ lần nạp đang chạy, `dispose` policy, về `empty`; cổng chết theo nên opener bị gỡ tới khi `attachPolicy` lần nữa |
| `getPolicy()` | `PolicyStatus` hiện tại |
| `startRollout({ task? })` | Chỉ `idle`; policy chưa `ready`: `policy.not_loaded`; `needsTask` thiếu `task`: `runtime.invalid_argument`; policy cần camera mà chưa có cổng camera, hoặc lần lấy ảnh thử (hạn `CAMERA_PROBE_TIMEOUT_MS` 2000 ms) lỗi hay sai cỡ: `camera.disconnected`. Mọi kiểm làm trước khi chạm thiết bị; rồi đi đúng đường `startPolicyRollout` |
| `getRollout()` | `RolloutStats` (= `RolloutStatus` của hợp đồng + `busyAfterCancel`) của lượt đang chạy hoặc vừa xong |

- Sự kiện: `runtime.policy` mỗi lần pha nạp đổi; `runtime.rollout` khi pha đổi, ≤ 2 Hz lúc chạy, một lần cuối khi
  đóng. Phát qua `ControlRuntimeOptions.emitRollout` (tách khỏi `emit` để kiểu `emit` của Studio không đổi).
- Mất kết nối (`PolicyRuntime.onConnectionChange` báo `connected: false`, mã `policy.disconnected` hoặc
  `policy.unauthorized`): tick kế tiếp vào `fault` với đúng mã, không chạy nốt hàng đợi. `policy.unauthorized`
  thuộc nhóm lỗi không làm lại được.
- Dừng chỉ bằng `stop()`/`estop()` của `RuntimeApi`. `startSourceRollout({ fps, source })` (tên cũ
  `startRollout`) còn cho test và nguồn lệnh nội bộ, không qua RPC.
- **Bề mặt RPC:** từ Studio chỉ được phục vụ đúng 5 phương thức của `RuntimeRolloutApi`: `loadPolicy`,
  `unloadPolicy`, `getPolicy`, `startRollout`, `getRollout`. `attachPolicy`, `attachCamera` (`RolloutHostApi`),
  `startPolicyRollout` và `startSourceRollout` không bao giờ lộ qua RPC: chúng nhận cổng, `PolicyRuntime` hay nguồn
  lệnh tuỳ ý, tức là đường vào lệnh chuyển động không qua kiểm của `startRollout`. Bảng handler của control.worker
  (`handlersOf` ở Studio) phải liệt kê từng tên như với `RuntimeApi`, không trải cả đối tượng runtime vào bảng.

Cách nối ở control.worker (lane Studio):

```ts
import { PolicyLinkRuntime } from '@faibotic/policy/link';
const api = createControlRuntime({ emit, emitRollout: (e, p) => host.emit(e, p), recordLink });
// Mỗi lần main trao cổng policy mới (lúc khởi động và sau unloadPolicy):
api.attachPolicy((req, onPhase) => {
  const p = new PolicyLinkRuntime(policyPort, { ...req, onPhase });
  return { policy: p, selfTest: () => p.selfTest(), release: () => p.detach() };
});
// Cổng camera (main trao lúc khởi động; đầu kia là camera.worker):
const camera = cameraPortSource(cameraPort); // từ '@faibotic/runtime'
api.attachCamera(camera.images);
```

Cổng camera (C8, `src/rollout/camera.ts`): control.worker gửi `{ type: 'image', seq, t, cameras }` (`t` là mốc của
quan sát), chờ `{ type: 'images', seq, images }` cùng `seq`. Phần camera.worker (lane Studio) phải: với mỗi camera
đã xin, lấy khung mới nhất có `tCaptureMs ≤ t`, co giãn cả khung về đúng `width` x `height` (không cắt), đổi RGB8
HWC, gửi bản sao với `data` chuyển bằng transfer; camera chưa `streaming` thì `null`; không giao `VideoFrame`,
không đổi kết quả `take` của recorder. Runtime từ chối (`camera.disconnected`) ảnh thiếu, sai cỡ, độ dài sai hoặc
vượt `MAX_IMAGE_BYTES`, và khung có mốc không hợp: cũ hơn `MAX_IMAGE_AGE_MS` (`t − tCaptureMs` > 100 ms, 3 chu kỳ ở
30 Hz, ngưỡng tạm; camera đóng băng) hoặc ở sau mốc đã xin quá `MAX_IMAGE_FUTURE_MS` (2 ms, ngưỡng tạm), kèm
`detail.reason` `stale`/`future`. Trả lời muộn sau khi lần xin bị huỷ bị bỏ. Đo lại tuổi khung ở T5.2 với camera
thật rồi chốt ngưỡng.

## Tay nhiều servo, khớp khoá, calibration định dạng riêng (PLAN 3.15, `contracts/m1`)

Runtime cài `RuntimeDeviceApi` (`describeArm`, `finishDeviceCalibration`, `useDeviceCalibration`,
`getDeviceCalibration`) và xử lý mọi trường C4 mới; test ở `test/m1.test.ts` (TM.9) trên tay giả
`@faibotic/runtime/testing` `fakeM1Plugin` (13 khớp, 4 servo B, lift khoá, 3 bánh xe).

- Kết nối: sau `plugin.connect`, trước mọi lệnh torque, `checkPluginSupport` từ chối (`runtime.invalid_argument`,
  `detail.field`) plugin khai trường C4 runtime không biết, servo trùng ID, servo chính khác `motorId`, `limits`
  sai, hoặc khai `calibrationFormat` mà thiếu `finishDevice`, `useDeviceCalibration`, `commandBounds`.
- Calibration: tay có `calibrationFormat` chỉ dùng hàm thiết bị; gọi nhầm loại thì `runtime.invalid_argument`,
  `detail.field = 'calibration'`. `hal.calibration_invalid` từ `useDeviceCalibration` cũng thành mã đó. Huỷ
  calibrate dùng lại bản trước qua `useDeviceCalibration`.
- Biên lệnh: thiết bị có `commandBounds()` thì dùng bảng đó giao `JointSpec.limits`, luôn kẹp kể cả
  `clampToRange = false`. Khớp `locked`, thiếu khoá, biên không hữu hạn, `min > max` hay giao rỗng: bỏ riêng khớp
  đó cả phiên (giữ vị trí, `Runtime.lastRejected()`). Bảng rỗng: `hal.not_calibrated`, không mở phiên. Tay kiểu
  LeRobot khai `limits`/`locked`: biên LeRobot giao `limits`, luôn kẹp. Bảng ghép lái khớp `locked`:
  `runtime.invalid_joint_map`.
- Lỗi thiết bị tự chốt (`hal.pair_mismatch`, `hal.out_of_soft_limits`, `hal.torque_enable_failed`): trong vòng nóng
  vào `fault` ngay ở tick gặp lỗi, không gửi lệnh giữ tới follower; ngoài vòng (`setTorque`, `configure`) cũng vào
  `fault`. `reset` sau lỗi này đi như sau dừng khẩn: đường khẩn mọi tay, xác nhận tắt, `resume()`, rồi
  `clearFault()`. Mọi `reset` gọi `clearFault()` sau `resume()`.
- Báo cáo dừng khẩn theo servo: đường khẩn treo hoặc báo cáo dự phòng sau `configure` lỗi liệt kê đủ servo của
  plugin (gồm servo B và `auxServos`); tay một-servo-một-khớp giữ báo cáo như cũ.
- Nạp lại calibration khi servo đang giữ lực: HAL M1 từ chối (`hal.torque_on`, `detail.motors`), runtime trả đúng
  mã đó kèm `detail.role` và câu "tắt torque tay … trước khi nạp lại calibration", giữ bản đang dùng, không gửi gói
  nào. Runtime **không** tự tắt torque (tay sẽ rơi): người dùng đỡ tay rồi tắt torque, nạp lại. Test
  `TM.10.torque_on` (`test/m1-worker.test.ts`).

### Vào phiên lỗi thì nhả torque (cả SO-101)

Vào `teleop`/`rollout` gồm: kiểm nhiệt → `configure()` (follower bật torque) → đọc điểm tựa `readState` của follower.
Lần đọc điểm tựa lỗi (`abortEntry`) thì phiên không mở và torque của mọi tay đã `configure` trong lượt đó bị nhả:

| Lỗi ở lần đọc điểm tựa | Runtime làm | Trạng thái |
|---|---|---|
| Lỗi thường (`bus.timeout`, `bus.disconnected`…) | `setTorque(false)` từng tay, đọc lại `readTorque()` | `idle`; còn bật hoặc không đọc được: `fault` + `runtime.estop_incomplete` (`phase: 'start'`, liệt kê đủ servo) |
| Lỗi thiết bị tự chốt (`hal.pair_mismatch`…) | `fault`, đường khẩn mọi tay của lượt, chốt bus tới `reset` | `fault`; `reset` đi đủ chuỗi đường khẩn → `resume` → `clearFault` |
| Dừng khẩn chen vào ở bất kỳ điểm nào | Báo cáo của đường khẩn quyết định; `abortEntry` không gửi thêm gì, không kéo về `fault` | `estopped` (hoặc `fault` nếu đường khẩn không xác nhận) |

Đây là hành vi đổi so với trước m1-runtime (a), áp dụng cả SO-101: **follower mất lực ngay khi vào phiên lỗi và
có thể rơi theo trọng lực.** Lý do: phiên không mở thì không có vòng nào giữ vị trí, để torque bật là tay giữ lực
không ai điều khiển. Test: `TM.9.entry.*` trong `test/m1.test.ts` (gồm sáu ca dừng khẩn chen vào, mô tả `abortEntry
và dừng khẩn chen vào`).

Câu cho Studio (lane UI làm sau, chưa có trong `apps/studio`): khi `startTeleop`/`startRollout` bị từ chối mà
`ArmInfo.torque` của follower về `false`, hiện cảnh báo "Không vào được phiên, tay đã nhả lực. Đỡ tay trước khi thử
lại." Trước nút bắt đầu phiên cũng nhắc "Đặt tay ở tư thế thấp hoặc đỡ tay: nếu vào phiên lỗi, tay sẽ nhả lực."

## Đề xuất đổi hợp đồng (chưa sửa contracts)

1. Đã xong: C5 record (`openDataset` … `getRecord`, PLAN 3.7) và C5 rollout (`RuntimeRolloutApi`, PLAN 3.12; xem mục "C5 rollout"). `armInfo(role)` vẫn là phương thức của lớp `Runtime`, chưa qua RPC. Đề xuất: thêm `busyAfterCancel` vào `RolloutStatus` của hợp đồng (runtime đang trả thêm trường này qua `RolloutStats`).
2. Đã xong: C5 có `useCalibration({ role, calibration })` (PLAN 3.6 mục 2: UI chọn file trùng servo hoặc bản trên servo lúc kết nối), phục vụ qua RPC như mọi phương thức khác.

## Điểm ghép control.worker (`@faibotic/runtime/worker`)

`createControlRuntime({ emit })` trả đối tượng cài `RuntimeApi` (C5) và `SimControlApi`.
Runtime chọn transport theo `ArmConnectRequest`: `kind: 'fake'` thì dùng bus của tay ảo trong `rig`;
`kind: 'webserial'` thì dùng cổng thứ `portIndex` trong `navigator.serial.getPorts()`. Cả hai mở ở
1.000.000 baud, qua HAL SO-101 và `StsBus` thật. Bộ quy đổi dùng để suy biên kẹp là `v0_6_1` của
`@faibotic/lerobot-compat`, cùng bản HAL dùng; Studio không truyền gì.

```ts
import { createControlRuntime } from '@faibotic/runtime/worker';
const api = createControlRuntime({ emit: (event, payload) => host.emit(event, payload) });
```

Những điểm khác với `FakeRuntime` mà Studio cần biết:

- **Calibrate:** các bước lấy từ HAL là `prepare`, `center`, `range`; `FakeRuntime` dùng `set_middle`, `record_range`. Ở bước `range`, tay ảo tự quét từng khớp, khoảng 18 s cho 6 khớp. Studio vẫn phải gọi `stopCalibrationRange`.
- **Teleop:** cả hai tay phải có calibration đang dùng. Sau `connect`: có file thì `useCalibration(file)`; không có file thì hỏi người dùng rồi `useCalibration(await readCalibration(role))` và lưu thành file. Với tay ảo mới (servo xuất xưởng), gọi `simPresetCalibration(role)`.
- **Leader ảo chỉ chạy khi có lệnh.** Leader đứng yên cho tới `startTeleop` (khi đó tự chạy quỹ đạo) hoặc lệnh twin: `twinSetJoints({ role, joints })` (radian) hay `twinPlay({ role, clip })` với `clip` là `hold`, `trajectory` hoặc `sweep`. Lệnh twin chỉ dời vị trí cơ học của tay ảo (như tay người đẩy), không ghi `Goal_Position`; tay nối WebSerial bị từ chối (`runtime.invalid_argument`). Dừng khẩn dừng mọi clip.
- **`simFault`:**
  - mỗi lần gọi thay lỗi đặt trước đó (như ô chọn một giá trị), `none` gỡ hết;
  - `overheat`, `low_voltage` đặt vào servo 3 (`elbow_flex`), `diagnose` báo mức `error`;
  - `motor_missing`: servo 4 (`wrist_flex`) đổi sang ID 200, không trả lời gói nào gửi tới ID 4;
  - `stuck_joint`: servo 4 kẹt cơ khí, không có bit lỗi; tay người (twin) không xoay được khớp này, nên
    calibrate báo `hal.calibration_invalid` (với `BasicRig`; `VirtualRig` chưa chặn tay người);
  - `disconnect` là rút USB ảo; transport giữ trạng thái mất kết nối như cổng WebSerial đã chết, cắm lại
    xong phải ngắt rồi kết nối lại tay;
  - `bus_timeout` chưa hỗ trợ, trả `runtime.invalid_argument`.
- **Teleop không đọc byte lỗi servo** (như `sync_read` của LeRobot): quá nhiệt, điện áp thấp giữa teleop
  không làm phiên `fault`; chỉ thấy ở `diagnose`.
- **Bộ kit ảo:** mặc định là `BasicRig`, dựng trên `VirtualStsBus`. Khi `VirtualRig` của `@faibotic/sim` vào nhánh chính thì truyền nó qua `rig`.
- **Giới hạn bước mặc định** là 5 đơn vị/tick, nên follower bám chậm hơn bản giả khi leader đi nhanh.

### Faibot M1 trên bus ảo (PLAN 3.15, TM.10)

- `createControlRuntime` mặc định đăng ký `so101_leader`, `so101_follower` và `faibot_m1` (`createM1Plugin`). Plugin M1
  chặn mọi transport khác `fake` tới khi `M1_LIMITS_HARDWARE_READY` (giới hạn đã theo v0.4.5 nhưng chưa kiểm trên tay thật):
  kết nối M1 qua WebSerial nhận `hal.config_mismatch`, không gói nào ra cổng.
- `kind: 'fake'` với `type: 'faibot_m1'` lấy bus của `SimRig.m1(role)`: `BasicRig` dựng `VirtualM1` của @faibotic/sim
  (20 ID) trên cùng đồng hồ; `VirtualRig` cũng có `m1(role)`. Rig không có `m1` thì `runtime.invalid_argument`.
- `simPresetCalibration('follower')` với M1: file `faibot-m1-calibration/1` đúng của tay ảo (`m1SimCalibration(zeros)`:
  mặc định SDK, zero theo độ lệch lắp ráp của tay ảo), dùng qua `useDeviceCalibration`, không ghi EEPROM.
- Calibrate M1: `prepare`, `zero`, `gripper_range`. Tay ảo đứng ở tư thế `home` (tư thế chuẩn đo zero). Ở
  `gripper_range` tay ảo tự quét hai kẹp mở → đóng → mở trong `M1_GRIPPER_SWEEP_MS` (2,4 s); Studio vẫn gọi
  `stopCalibrationRange` rồi `finishDeviceCalibration`. Lỗi bước giữ `detail` của HAL (`motor` của servo lệch zero).
- Twin M1: `twinSetJoints` theo tên khớp M1 (rad, %, m), chỉ dời khớp mà mọi servo đang tắt torque; khớp lạ:
  `runtime.invalid_argument`. `twinPlay`: `hold` dừng, `sweep` quét kẹp, `trajectory` bị từ chối (M1 là follower).
- Lỗi giả: `simFault` nhận `SIM_FAULTS` và `DEVICE_SIM_FAULTS`; runtime khai `acceptsDeviceFaults: true` để
  `control-host` của Studio chuyển lỗi theo loại tay. Trên M1 (bảng `M1_SIM_FAULTS`):

  | Tên | Servo/khớp | Lỗi trên VirtualM1 | Hệ quả mong đợi |
  |---|---|---|---|
  | `overheat` | `left_shoulder_b` (17) | bit OVERHEAT | vào phiên: từ chối `bus.overheat`; giữa teleop: plugin dừng cặp vai trái (servo của cặp báo lỗi), `hal.pair_mismatch` |
  | `low_voltage` | `left_shoulder_b` | bit VOLTAGE | giữa teleop: như trên, `hal.pair_mismatch` |
  | `motor_missing` | `left_elbow_b` (19) | `silent` | diagnose báo servo thiếu; giữa teleop: `runtime.watchdog` sau ~220 ms (xem giới hạn dưới bảng) |
  | `stuck_joint` | `left_elbow_b` | `pair_drift` khuỷu trái 30° | bước `zero` báo `hal.calibration_invalid` (`motor`) |
  | `disconnect` | cả bus | rút USB ảo | giữa teleop: `bus.disconnected` ngay tick sau |
  | `bus_timeout` | | chưa hỗ trợ | `runtime.invalid_argument` |
  | `pair_mismatch` | vai trái | `pair_drift` 6° | giữa teleop: `hal.pair_mismatch` sau 3 lần đọc (~71 ms), `fault` cùng tick; bật lại bị từ chối tới khi gỡ lỗi |
  | `servo_overload` | `left_shoulder_b` | `overload` 900 ‰ + bit OVERLOAD | giữa teleop: `hal.pair_mismatch` |
  | `wheel_torque_on` | 3 bánh | `wheel_torque_on` | dừng khẩn, ngắt tắt cả 3 bánh |
  | `outside_soft_limits` | `left_wrist_flex` | ngoài giới hạn 10° | bật torque bị từ chối `hal.out_of_soft_limits` |

  Giới hạn đã biết: servo B im lặng giữa teleop thì lần đọc 17 servo hết hạn nóng của runtime (12 + 3 ms) trước khi
  HAL đọc lại xong, nên mã lỗi runtime báo là `runtime.watchdog` (vào `fault` trong 250 ms), không phải
  `hal.pair_mismatch`. Lực thì không giữ: HAL vẫn chạy nốt lần đọc trong nền, chốt và tắt torque các cặp, nên torque
  về 0 sau khoảng 200 ms (QA đo trên sim) và từ 300 ms không servo nào còn trả lời mà bật torque (test
  `TM.10.loop.motor_missing` khẳng định). Hạn giữ 3 s của watchdog lúc đó chỉ còn là goal trên servo đã tắt lực. Việc
  còn (vùng hal): để mã lỗi đúng là lệch cặp, chỉnh hạn nóng của M1 hoặc đường đọc lại.

  Mỗi lần đặt thay lỗi cũ; `none` gỡ hết. Tay SO-101 nhận lỗi của `DEVICE_SIM_FAULTS`: `runtime.invalid_argument`
  (`detail.field = 'fault'`). Studio hiện chỉ dùng `pair_mismatch`; tên còn lại sẵn cho màn Kiểm tra.
- Ghi dataset và chạy policy với follower có calibration định dạng riêng (Faibot M1) bị khoá ở bản này (PLAN 3.15
  "Khoá ở đợt 1"): `startRecord`, `startRollout`, `startPolicyRollout` trả `runtime.invalid_argument`,
  `detail.field = 'followerType'`, câu "M1 chưa hỗ trợ ghi/chạy policy ở bản này", trước khi chạm thiết bị hay nạp
  policy. `startSourceRollout` (nội bộ, không qua RPC) không bị khoá. Test `TM.10.lock.record_rollout`.
- Số đo TM.10 (đồng hồ ảo, `test/m1-worker.test.ts`): teleop đối xứng 60 s ở 30 Hz, 59 sự kiện tick, `missedDeadlines`
  0, hz 30,00, 1800 gói Goal tới mỗi servo được lái (16 servo); lift và 3 bánh 0 gói ghi; dừng khẩn tới đủ 20 servo.
  Chưa đo trên phần cứng.
