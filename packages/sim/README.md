# @faibotic/sim

Giả lập khi chưa có kit: bus servo ảo (`VirtualStsBus`), digital twin SO-101 (`VirtualArm`, `VirtualRig`),
camera giả, cảnh bàn F012. Không chạy phần cứng; mọi test dùng giả lập.

## Bus ảo

- Đúng giao thức STS3215 ở mức byte; lỗi giả theo luật, tình trạng servo, rút USB, trùng ID, chia đoạn.
- `Lock` (55) như bảng nhớ Feetech: ghi vùng EEPROM (địa chỉ < 40) có hiệu lực ngay; chỉ được lưu khi
  `Lock = 0`. `powerCycle()` nạp lại EEPROM từ bản lưu, SRAM về mặc định (torque tắt, `Lock = 1`).
- `timing: 'instant'`: gói trả lời sẵn sàng ngay (twin chạy bằng đồng hồ thật trong worker). `wireLimit`:
  giới hạn nhật ký dây cho phiên dài.
- Dừng khẩn (T2.6): gói quảng bá không có trả lời; `collisions: true` làm mất gói lệnh tới lúc servo đang trả
  lời; `dropRequest` nuốt gói theo điều kiện; `received` là nhật ký gói lệnh đã nhận (kèm `lost`).

## Tay giả 7 khớp, hai bus (WP-106)

`VirtualFake7` kiểm HAL không gắn cứng với SO-101: bus `base` (joint_1–joint_4, ID 1–4) và bus `wrist`
(joint_5, joint_6, gripper, ID 1–3) là hai `VirtualStsBus` riêng, chung đồng hồ; ID trùng giữa hai bus. Không có
mô hình động học: test đặt vị trí cơ học bằng `setActual`, chặn cơ khí ±900 bước quanh vị trí giữa (rút theo
seed). `calibration()` là calibration đúng của tay, `writeCalibration(c)` ghi thẳng vào servo. Đi cùng plugin
`fake7_leader`/`fake7_follower` của `@faibotic/hal` (T1.6).

## Digital twin (WP-203)

`VirtualArm` = 6 servo ảo nối mô hình `@faibotic/kinematics`: vị trí cơ học khớp i là
`zero[i] + q[i]·4096/2π` (ước lượng, chưa đo), có chặn cơ khí theo biên khớp. `arm.bus` là `SerialPeer` (C1):
bọc bằng `FakeSerialTransport` rồi đưa cho plugin `so101_leader`/`so101_follower`, nên calibrate, kiểm tra,
teleop đi đúng đường HAL như kit thật.

| API | Việc |
|---|---|
| `new VirtualArm({ role, clock?, seed?, zero?, pose?, calibration?: 'factory' \| 'twin' \| LeRobotCalibration, bus? })` | Tạo tay. `'factory'` (mặc định) phải calibrate; `'twin'` như kit đã calibrate |
| `arm.joints()`, `arm.jointsByName()`, `arm.bodies()` | Góc khớp (radian mô hình), FK cho cảnh 3D |
| `arm.setJoints({ elbow_flex: 0.4 })` | Người cầm kéo khớp (radian). Kẹp theo biên; khớp đang bật torque không nhúc nhích |
| `arm.play({ kind: 'trajectory', seed, speed?, amplitude? })` | Quỹ đạo mượt có seed (leader cho teleop) |
| `arm.play({ kind: 'sweep', msPerJoint? })` | Về tư thế giữa rồi quét từng khớp hết biên (bước `range` của calibrate) |
| `arm.play({ kind: 'hold' })`, `arm.stop()`, `arm.currentMotion` | Dừng; xem chuyển động đang chạy và đã xong chưa |
| `arm.calibration()`, `twinCalibration(zero)` | Calibration "đúng" của tay (quét đủ biên cho ra đúng bản này) |
| `new VirtualRig({ clock, seed, arms })`, `rig.arm(role)` | Bộ kit một leader, một follower; tay giữ nguyên qua các lần kết nối |

`ArmMotion` là dữ liệu thuần, clone được qua RPC: UI gửi xuống worker để điều khiển leader ảo.

### Điểm ghép cho `runtime/src/worker/`

```ts
const rig = new VirtualRig({ clock: new RealClock(), arms: { leader: { bus: { timing: 'instant' } },
  follower: { bus: { timing: 'instant' } } } });
async function openTransports(req: ArmConnectRequest): Promise<ConnectContext> {
  const transports: Record<string, SerialTransport> = {};
  for (const [name, b] of Object.entries(req.buses)) {
    const t = b.kind === 'fake' ? new FakeSerialTransport(rig.arm(req.role).bus) : await openWebSerial(b);
    if (b.kind === 'fake') await t.open({ baudRate: 1_000_000 });
    transports[name] = t;
  }
  return { transports };
}
```

Plugin cho tay ảo dùng đồng hồ thật mặc định (`so101Follower`, `so101Leader`), cùng gốc với `RealClock`.

```sh
pnpm vitest run --project @faibotic/sim
```
