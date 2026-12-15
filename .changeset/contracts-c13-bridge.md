---
'@faibotic/contracts': minor
---

Thêm C13 `infra/bridge.ts` và đặc tả `infra/bridge-protocol.md` (`BRIDGE_PROTOCOL_VERSION` 1): giao thức WebSocket giữa `RemotePolicyRuntime` và policy-bridge, xác thực trong thông điệp `hello`, token phiên là bearer 8 giờ gắn với chữ ký model (không thu hồi riêng từng token; đổi khoá hoặc đổi model thì token cũ mất hiệu lực), mã đóng `BRIDGE_CLOSE`, ảnh `jpeg`/`png`/`raw`. Chỉ thêm, `CONTRACTS_VERSION` giữ 2.
