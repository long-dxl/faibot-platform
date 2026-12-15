# policy-bridge

Cầu nối WebSocket giữa Faibotic Studio và một policy LeRobot 0.6.1 (ACT, SmolVLA...) chạy trên máy có GPU.
Studio gửi quan sát (state và ảnh), bridge trả cả cụm hành động; Studio thực thi cụm ở 30 Hz và xin cụm mới
khi hàng đợi còn dưới một nửa. Giao thức: `packages/contracts/src/infra/bridge-protocol.md`.

## Cài

Python 3.12. Phụ thuộc lõi ghim phiên bản và hash trong `requirements.lock`:

```sh
python -m venv .venv
.venv/bin/pip install --require-hashes -r services/policy-bridge/requirements.lock
.venv/bin/pip install --no-deps -e services/policy-bridge
.venv/bin/pip install lerobot==0.6.1   # chỉ trên máy chạy policy thật
```

Chỉ chạy policy giả để thử kết nối thì không cần `[lerobot]`.

## Chạy

```sh
# 1. Tạo khoá chia sẻ (file quyền 0600). Chuyển khoá cho người dùng Studio qua kênh riêng.
python -m policy_bridge gen-key ~/.config/faibotic/bridge.key

# 2a. Cùng máy với trình duyệt: ws://127.0.0.1:8765/ws
python -m policy_bridge serve --key-file ~/.config/faibotic/bridge.key \
  --policy lerobot --checkpoint <thư mục pretrained_model hoặc repo Hub> --device cuda

# 2b. Máy khác trong lab, qua Tailscale: wss://<máy>.<tailnet>.ts.net/ws
#     CSP của Studio chỉ cho wss://*.ts.net ở cổng 443, nên bridge phải nghe cổng 443
#     (cần quyền mở cổng thấp, ví dụ setcap cap_net_bind_service cho python).
tailscale cert <máy>.<tailnet>.ts.net
python -m policy_bridge serve --key-file ~/.config/faibotic/bridge.key --host 0.0.0.0 --port 443 \
  --tls-cert <máy>.<tailnet>.ts.net.crt --tls-key <máy>.<tailnet>.ts.net.key \
  --policy lerobot --checkpoint <...> --device cuda

# 2c. Sau Cloudflare Tunnel (tunnel lo TLS): bridge nghe trên loopback
python -m policy_bridge serve --key-file ~/.config/faibotic/bridge.key --behind-proxy --policy lerobot ...
```

Policy giả để thử (CPU, không tải gì): `--policy fake --fake-camera front=640x480 --fake-chunk 50`.

Tuỳ chọn khác: `--actions-per-chunk` (mặc định bằng `chunk_size` của policy), `--fps`, `--state-names`.
`python -m policy_bridge serve --help` liệt kê đủ.

## Bảo mật

- Bridge từ chối mở `ws://` không mã hoá trên địa chỉ không phải loopback; dùng `--tls-cert/--tls-key` hoặc
  `--behind-proxy`.
- Khoá chia sẻ và token chỉ đi trong thông điệp đầu của WebSocket, không qua URL hay header. Token hết hạn sau
  8 giờ; đổi khoá thì mọi token cũ mất hiệu lực.
- Kết nối không xác thực trong 3 giây bị đóng và không nhận được dữ liệu nào. Sai khoá thì bridge chờ 1 giây rồi
  mới đóng (tối đa 64 kết nối chờ đóng kiểu này; quá thì đóng ngay).
- Kết nối chưa xác thực: tối đa 256 toàn bộ và 8 trên mỗi địa chỉ IP. Vượt trần thì bridge đóng kết nối chờ lâu nhất
  (mã 4429), không từ chối kết nối mới, nên client có khoá đúng luôn vào được dù có nhiều kết nối mở rồi im lặng.
- Giới hạn còn lại khi chạy `--behind-proxy` (Cloudflare Tunnel, cổng công khai của HF Jobs): mọi kết nối đến từ
  địa chỉ của proxy nên trần theo IP bị tắt, chỉ còn trần tổng 256. Kẻ tấn công mở hơn 256 kết nối trong khoảng một
  lượt đi-về của client hợp lệ có thể đẩy client ra (client nối lại được); bridge không chặn được tấn công làm nghẽn
  băng thông. Trên cloud, giới hạn tốc độ nên đặt ở proxy, và tắt bridge ngay sau buổi dùng.
- Token là bearer 8 giờ, gắn với khoá và model đang chạy; không thu hồi riêng được. Lộ token thì đổi khoá (hoặc chờ
  hết hạn).
- Log không chứa khoá, token hay nội dung thông điệp. Logger `websockets` luôn ở mức WARNING vì ở mức DEBUG nó in
  nội dung khung.
- Chỉ có hai đường dẫn: `/ws` và `/healthz`.

## Chỉ nạp checkpoint tin cậy

`--checkpoint` nạp model và pre/post-processor bằng LeRobot; cấu hình processor có thể chỉ định lớp Python để tạo,
và LeRobot có thể tải mã hoặc trọng số từ Hub. Chỉ trỏ tới checkpoint của chính lab hoặc nguồn đã tin, ghim
revision khi lấy từ Hub.

## Ảnh

Studio mặc định gửi ảnh PNG (không mất dữ liệu). Đo trên ACT nhỏ: JPEG chất lượng 90 giữ sai lệch ảnh trung bình
dưới 2/255 nhưng làm action lệch khoảng 0,4 (đơn vị LeRobot), vượt ngưỡng 0,01; vì vậy JPEG chỉ nên bật sau khi đo
lại trên đúng model sẽ dùng (`tests/test_jpeg.py`).

## Kiểm

```sh
.venv/bin/pip install --require-hashes -r services/policy-bridge/requirements.lock \
  -r services/policy-bridge/requirements-dev.lock   # công cụ kiểm, ghim hash
sh services/policy-bridge/run.sh          # ruff, mypy strict, pytest
BRIDGE_PYTHON=/đường/dẫn/python sh services/policy-bridge/run.sh
pnpm vitest run --project @faibotic/policy-remote   # client TypeScript, gồm test với bridge thật
```

CI: `.github/workflows/bridge.yml` chạy đủ hai bước trên khi `services/policy-bridge` hoặc client đổi.

Test dùng ACT dựng tại chỗ (không tải trọng số) cần `lerobot==0.6.1`; thiếu thì tự bỏ qua và ghi lý do.

Dependency: `websockets` (BSD-3-Clause), `numpy` (BSD-3-Clause), `pillow` (MIT-CMU); tuỳ chọn `lerobot`
(Apache-2.0).
