# Faibotic Core

Phần mềm chạy trên trình duyệt cho tay robot SO-101: kiểm tra servo, calibrate, teleop, ghi dữ liệu, train trên Hugging Face Jobs và chạy policy. Định dạng dữ liệu tương thích LeRobot 0.6.1.

Trạng thái: đang dựng nền, chưa có bản dùng được.

## Chạy

Cần Node 26 và pnpm 12.21.0. Không cần phần cứng: test chạy trên bus servo ảo và camera giả.

```sh
npm i -g pnpm@12.21.0
pnpm i
pnpm verify
```

## Cấu trúc

| Thư mục | Nội dung |
|---|---|
| `packages/contracts` | Kiểu và hằng của hợp đồng giao diện giữa các gói |
| `packages/{transport,feetech,hal,runtime}` | Driver servo Feetech, lớp tay robot, vòng điều khiển 30 Hz |
| `packages/{kinematics,sim}` | Động học SO-101, robot ảo, camera giả |
| `packages/lerobot-compat` | Calibration, quy đổi đơn vị, dataset v3 theo LeRobot 0.6.1 |
| `packages/{hub,train,policy,policy-remote}` | Hugging Face Hub, train trên HF Jobs, chạy policy |
| `packages/ui-tokens`, `apps/studio` | Giao diện |
| `services/policy-bridge` | Máy chủ WebSocket chạy policy lớn trên GPU của lab |
| `tools/` | Test đối chiếu với LeRobot Python, kịch bản job train, xuất ONNX |

## Bridge của lab

CSP của Studio chỉ cho WebSocket tới `*.hf.jobs`, `*.ts.net` (`tailscale cert`) và bridge cùng máy ở cổng mặc định 8765 (`ws://localhost:8765`, `ws://127.0.0.1:8765`; hằng trong `tooling/bridge-defaults.json`). Host khác (Cloudflare Tunnel, tên miền riêng) hoặc cổng localhost khác khai lúc build: `FAIBOTIC_BRIDGE_HOSTS=wss://bridge.lab.example.edu,ws://localhost:9000 pnpm --filter @faibotic/studio build`, và sinh header cho host bằng `FAIBOTIC_BRIDGE_HOSTS=… pnpm headers:vercel`. Chỉ nhận `wss://<host>[:cổng]`, `wss://*.<tên miền ≥ 3 nhãn>` (không dưới miền dùng chung như github.io, vercel.app) và `ws://localhost:<cổng>`, `ws://127.0.0.1:<cổng>`; giá trị sai làm build dừng.

## Đóng góp và bảo mật

- Đóng góp: `CONTRIBUTING.md` (commit ký DCO bằng `git commit -s`).
- Báo lỗ hổng: `SECURITY.md`.

## License

Apache-2.0, xem `LICENSE` và `NOTICE`. Tên và logo Faibotic: xem `TRADEMARKS.md`.
