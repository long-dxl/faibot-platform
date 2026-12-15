# Bảo mật

## Báo lỗ hổng

Không mở issue công khai cho lỗ hổng bảo mật. Báo riêng qua tính năng **Report a vulnerability** (thẻ Security) của repo trên GitHub. Ghi: phiên bản hoặc commit, cách tái hiện, ảnh hưởng.

Chúng tôi xác nhận đã nhận trong 3 ngày làm việc và báo hướng xử lý trong 14 ngày.

## Phạm vi

- Studio (ứng dụng web) và các gói trong `packages/`.
- `services/policy-bridge` (máy chủ WebSocket do lab tự chạy).
- Kịch bản job train trong `tools/train-job`.

## Thiết kế liên quan

- Không có máy chủ Faibotic giữ dữ liệu hay token của người dùng.
- Token Hugging Face mặc định chỉ nằm trong bộ nhớ phiên, không ghi vào log.
- CSP giới hạn `connect-src`; `Permissions-Policy` chỉ cho `serial` và `camera` trên chính origin của Studio.
- Bridge xác thực bằng khoá chia sẻ đổi lấy token phiên HMAC có hạn.
- Giới hạn đã biết: bridge chạy sau proxy (`--behind-proxy`: Cloudflare Tunnel, cổng công khai trên cloud) thấy mọi kết nối cùng một địa chỉ nên không còn trần theo IP, chỉ còn trần tổng 256 kết nối chưa xác thực; cần đặt giới hạn tốc độ ở proxy và tắt bridge sau buổi dùng.
- CI quét secret, kiểm license và lỗ hổng của dependency.

## Phần cứng

Phần mềm điều khiển motor thật. Lỗi khiến tay robot chuyển động ngoài ý muốn (bỏ qua giới hạn khớp, dừng khẩn không tác dụng, watchdog không chạy) được xử lý như lỗ hổng bảo mật.
