# sim-m1lite

Sim MuJoCo trạm bàn Faibot M1 bản gọn cho Pick & place: giao diện LeRobot 12 chiều + 3 camera, chuyên gia kịch bản sinh demo, chạy policy ACT đã xuất ONNX và đo tỉ lệ thành công. Thiết kế: `docs/M1-LITE-policy.md`.

## MJCF robot: tham chiếu, không chép

Repo này không chứa MJCF hay mesh của robot. `mjcf.py` đọc `sim/m1.xml` của repo robot ở commit ghim `4aaaa56` (sha256 `93b96c81…a111`) bằng `git show`, từ checkout ở `FAIBOT_M1_REPO` (bắt buộc khi chưa có `.cache/m1.xml`), ghi vào `.cache/m1.xml` (git bỏ qua). Máy không có checkout robot thì chép sẵn `.cache/m1.xml` từ máy có checkout; file được kiểm sha256 trước khi dùng. Khi dựng cảnh, mọi mesh hiển thị bị bỏ (file STL ở repo robot); camera render hình va chạm hộp/viên nang có màu. Đổi commit ghim thì sửa `M1_COMMIT` và `M1_SHA256` cùng lúc.

MJCF ghim đã có trạm hai tay G1b (hai vai cách 0,475 m, camera đầu trên cột trạm chúi 50°), kẹp AM-ARM200 một hàm quay (`<bên>_gripper` 0–1,11701 rad = 0–64°, ngón cố định trên bàn tay, TCP nằm trên mặt ngón cố định) và camera cổ tay phải đã nhìn ra trước: sim không ghi đè số nào của robot. Ảnh camera cổ tay phải xoay 180° so với tay trái (trục lên của camera ngược nhau), theo MJCF robot.

Cảnh trạm bàn: bỏ khớp đế, bánh, lift (trạm cố định, độ cao lift 0), thêm bàn (mặt ở z = 0,25 m), khối 3 cm (vị trí ngẫu nhiên ± 3 cm, xoay ± 20°) và ô đích 6 cm. Chuyên gia đặt TCP cách tâm khối nửa cạnh khối + 2 mm về phía ngón cố định rồi khép hàm (như `Robot.grasp_point` của SDK robot).

Giấy phép và ghi công: `NOTICE` cạnh đây. Không có trong git (chỉ dùng nội bộ): `m1.xml` của robot (repo robot chưa có file giấy phép ở gốc tại commit ghim), dataset demo, checkpoint, ONNX sinh ra.

## Giao diện

| | |
|---|---|
| `observation.state`, `action` | 12 chiều, tên và thứ tự `ARM_FEATURES` của plugin; khớp theo độ (góc MJCF, chưa đối chiếu calibration thật), kẹp 0 (hai ngón chạm) – 100 (hàm mở 64°) |
| Camera | `forward` (camera `head` trên xe nâng), `wrist_left`, `wrist_right`; 96×128, render offscreen (OSMesa trên Linux) |
| `robot_type` | `faibot_m1_lite_tram_ban` |
| Nhịp | 30 Hz, 17 bước vật lý mỗi chu kỳ; episode 200 bước (6,7 s) |
| Thành công | Cuối episode: tâm khối trong ô đích, khối nằm trên bàn, ngón không còn chạm khối |

## Chạy

Cần Python có `lerobot[training]==0.6.1` (biến `COMPAT_PYTHON`), `requirements.txt` ở đây (`mujoco==3.3.7`, Apache-2.0) và ở `tools/export-onnx`. Linux không GPU cần gói hệ `libosmesa6`.

```sh
python tools/sim-m1lite/mjcf.py                       # một lần, trên máy có checkout robot
sh tools/sim-m1lite/run.sh                            # test SIM.1–SIM.4
sh tools/sim-m1lite/e2e.sh                            # E2E dry-run: demo → train 20 bước → ONNX → rollout
EPISODES=40 TRAIN_STEPS=3000 EVAL_EPISODES=20 sh tools/sim-m1lite/e2e.sh   # train thật trên CPU
```

Từng bước: `gen_demos.py --root <thư mục> --episodes N` (ghi LeRobotDataset v3 bằng LeRobot 0.6.1, bỏ episode chuyên gia thất bại), `lerobot-train`, `tools/export-onnx/export_act.py`, `rollout.py --model <thư mục ONNX> --episodes N` (ORT CPU, cùng chữ ký `model.policy.json` Studio dùng; seed đánh giá từ 10000, không trùng seed demo).
