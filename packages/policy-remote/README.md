# @faibotic/policy-remote

`RemotePolicyRuntime`: cài đặt `PolicyRuntime` (C11) nói chuyện với `services/policy-bridge` qua WebSocket
(giao thức C13, `packages/contracts/src/infra/bridge-protocol.md`).

```ts
import { RemotePolicyRuntime } from '@faibotic/policy-remote';

const policy = new RemotePolicyRuntime({
  url: 'wss://gpu-lab.tail1234.ts.net/ws', // hoặc ws://127.0.0.1:8765/ws khi bridge cùng máy
  credentials: { key }, // khoá chia sẻ của lab; bị xoá khỏi bộ nhớ sau khi bridge cấp token
});
const spec = await policy.load();
const stop = policy.onConnectionChange((e) => {
  if (!e.connected) runtime.holdPosition(); // báo ngay khi mất kết nối, không chờ infer tiếp theo
});
const chunk = await policy.infer(observation); // cụm spec.chunkSize bước, không giữ hàng đợi
```

- URL kiểm bằng `checkBridgeUrl(url, connectSrc)` trước khi mở kết nối: chỉ `wss://<host>[:cổng]/ws`, hoặc
  `ws://localhost:<cổng>/ws`, `ws://127.0.0.1:<cổng>/ws`; không user, query, fragment, IPv6, dấu chấm cuối, nhãn rỗng; viết
  chữ thường ở dạng chuẩn; host và cổng phải khớp một mục `connect-src` của bản build (mặc định
  `BRIDGE_CONNECT_SRC_DEFAULT`; bản build có `FAIBOTIC_BRIDGE_HOSTS` thì truyền `connectSrc`). Lỗi là
  `runtime.invalid_argument` kèm `detail.reason`, không chứa URL; `load` báo `policy.load_failed`,
  `reason: bad_url`, `urlReason`.
- Token phiên chỉ nằm trong bộ nhớ của đối tượng; mất kết nối thì `infer` tiếp theo tự nối lại bằng token. Bridge
  khởi động lại với model khác thì client từ chối (`policy.disconnected`, `reason: spec_changed`).
- Mất kết nối: lời gọi đang chờ bị từ chối ngay bằng `policy.disconnected`; kết nối im lặng quá `staleMs`
  (mặc định 3 s, nhịp `ping` mỗi giây) cũng tính là mất.
- `onConnectionChange` theo C11: khi mất kết nối, sự kiện mang `error` (`ContractError` thuần) và `closeCode`.
  Bridge từ chối xác thực (đóng 4401, hoặc 4410 khi token hết hạn mà client không còn khoá) thì mã là
  `policy.unauthorized`, không `retryable`, client không tự thử lại; các trường hợp khác là `policy.disconnected`.
- Ảnh gửi PNG mặc định (`imageEncoding: 'png'`), mã hoá bằng `CompressionStream`, không qua canvas. `'jpeg'` cần
  `OffscreenCanvas` và chỉ nên bật sau khi đo lại sai lệch trên model thật; `'raw'` gửi RGB8 nguyên vẹn.
- `@faibotic/policy-remote/testing` xuất `FakeBridge`: bridge giả trong bộ nhớ cho test và e2e.

```sh
pnpm vitest run --project @faibotic/policy-remote
```

Test tích hợp với bridge Python thật chạy khi có `.venv/bin/python` ở gốc repo (hoặc biến `BRIDGE_PYTHON`) đã cài
các gói của `services/policy-bridge`; không có thì bỏ qua.
