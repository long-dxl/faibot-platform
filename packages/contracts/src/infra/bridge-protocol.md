# Giao thức policy-bridge, phiên bản 1 (C13)

Kiểu và hằng: `bridge.ts` cạnh file này. Bên dùng: `packages/policy-remote` (TypeScript, trình duyệt) và
`services/policy-bridge` (Python). Bộ thông điệp mẫu mà cả hai phía phải đọc và ghi giống nhau từng byte:
`services/policy-bridge/protocol-fixtures/`.

## Kết nối

- URL: `wss://<host>/ws`, hoặc `ws://localhost:<cổng>/ws` khi bridge cùng máy (cổng mặc định 8765). URL không
  mang khoá, token hay tham số nào.
- `GET /healthz` trả `200 ok`; đây là điểm HTTP duy nhất.
- Thông điệp đầu tiên của client là `hello` (khung văn bản, tối đa 4096 byte), gửi trong 3 giây sau khi mở.
  Trước khi xác thực xong, bridge không gửi thông điệp nào; sai thì bridge đóng kết nối bằng mã trong
  `BRIDGE_CLOSE`, lý do đóng rỗng.
- Bridge trả `welcome` kèm token phiên, mốc hết hạn và `PolicySpec` (C11). Từ đó cỡ thông điệp tối đa là
  `maxMessageBytes`. Thông điệp vượt cỡ (trước hay sau xác thực): bên nhận đóng 1009 (mã chuẩn RFC 6455).
- Một phiên đã xác thực tại một thời điểm. Phiên mới thay phiên cũ; phiên cũ bị đóng `4409`.
- Phiên mới luôn bắt đầu với trạng thái policy đã xoá (như sau `reset`).

## Xác thực

- Khoá chia sẻ: lab đặt khi chạy bridge (file quyền 0600, tối thiểu 24 ký tự; `--gen-key` sinh 32 byte ngẫu
  nhiên dạng base64url).
- `{"type":"hello","v":1,"key":"<khoá>"}`: bridge so khoá trong thời gian hằng (so SHA-256 của hai bên bằng
  `hmac.compare_digest`). Đúng thì cấp token mới hết hạn sau 8 giờ.
- `{"type":"hello","v":1,"token":"<token>"}`: nối lại bằng token còn hạn; `welcome` trả lại đúng token đó và
  mốc hết hạn cũ (không gia hạn).
- Token: `v1.<expMs>.<nonce>.<mac>`; `nonce` 16 byte ngẫu nhiên, `mac` = HMAC-SHA256(`K`,
  `"faibotic-bridge/token/v1|" + expMs + "|" + nonce`), `K` = HMAC-SHA256(khoá, `"faibotic-bridge/token-key/v1"`);
  hai trường cuối dạng base64url không đệm. Bản cài đặt của Faibotic còn gắn SHA-256 của `PolicySpec` vào `K`.
  Token là bearer 8 giờ: ai giữ token thì dùng được tới hết hạn; không có thu hồi riêng một token. Đổi khoá (hoặc
  đổi model) thì mọi token cũ mất hiệu lực. Client coi token là chuỗi mờ.
- Khi token của phiên hết hạn trong lúc đang nối, bridge đóng `4410`.
- Sai khoá, sai token, token hết hạn, thông điệp đầu không phải `hello` hợp lệ: đóng `4401` sau khoảng 1 giây.
- Quá nhiều kết nối chưa xác thực: bridge đóng kết nối chờ lâu nhất bằng `4429`, không từ chối kết nối mới.
- Khoá và token không xuất hiện trong URL, header, log hay thông điệp lỗi của hai phía.

## Khung văn bản

JSON UTF-8. Mã hoá chuẩn (để hai phía ra cùng byte): không khoảng trắng, khoá theo đúng thứ tự trong bảng,
số nguyên viết không có phần thập phân, số thực theo biểu diễn ngắn nhất còn đọc lại đúng (như
`JSON.stringify` của JavaScript), ký tự ngoài ASCII giữ nguyên.

| Loại | Chiều | Các khoá theo thứ tự |
|---|---|---|
| `hello` | client → bridge | `type`, `v`, `key` hoặc `token` |
| `welcome` | bridge → client | `type`, `v`, `token`, `expiresAtMs`, `spec`, `maxMessageBytes` |
| `reset` | client → bridge | `type`, `v`, `seq` |
| `reset_ok` | bridge → client | `type`, `v`, `seq` |
| `ping` | client → bridge | `type`, `v`, `seq` |
| `pong` | bridge → client | `type`, `v`, `seq` |
| `error` | bridge → client | `type`, `v`, `seq`, `code`, `message` |

`spec` theo thứ tự khoá của `PolicySpec`: `policyType`, `stateNames`, `actionNames`, `cameras` (mỗi camera:
`name`, `width`, `height`), `chunkSize`, `nActionSteps`, `fps`, `needsTask`.

`error.code` là một mã trong `BRIDGE_ERROR_CODES` (trùng mã C11). Lỗi không đóng kết nối.

## Khung nhị phân

```
byte 0..3     "FBR1" (ASCII)
byte 4..7     H: độ dài phần đầu, uint32 little-endian, 0 < H ≤ 65536
byte 8..8+H   phần đầu: JSON UTF-8 theo mã hoá chuẩn, đệm thêm dấu cách (0x20) ở cuối
              để (8 + H) chia hết cho 4
byte 8+H..    payload
```

| Loại | Chiều | Khoá phần đầu theo thứ tự | Payload |
|---|---|---|---|
| `obs` | client → bridge | `type`, `v`, `seq`, `tick`, `tMs`, `state`, `images`, `task` (chỉ khi có) | `state` số float32 LE, rồi byte từng ảnh theo thứ tự `images` |
| `actions` | bridge → client | `type`, `v`, `seq`, `tick`, `steps`, `actionDim`, `inferenceMs` | `steps * actionDim` số float32 LE, xếp theo bước rồi theo khớp |

Mỗi phần tử của `images`: `name`, `encoding` (`jpeg`, `png`, `raw`), `width`, `height`, `bytes`. `raw` là RGB8
xếp HWC, `bytes = width * height * 3`. Độ dài payload phải bằng đúng tổng đã khai; thừa hoặc thiếu là sai dạng.
`tMs` và `inferenceMs` làm tròn 3 chữ số thập phân trước khi mã hoá, đúng theo `Math.round(x * 1000) / 1000`.

Bridge kiểm: kích thước ảnh trong phần đầu của JPEG/PNG trùng `width`, `height` trước khi giải mã; ảnh và
state đúng chữ ký `PolicySpec`, sai thì trả `error` `policy.shape_mismatch`.

## Thứ tự và đồng thời

- Client gửi một `obs` rồi chờ `actions` hoặc `error` cùng `seq` trước khi gửi `obs` tiếp (C11: một `infer`
  tại một thời điểm). `obs` tới khi bridge còn đang suy luận thì bridge trả `error` `policy.busy`.
- `ping` và `reset` gửi được bất cứ lúc nào sau `welcome`; bridge xử lý `reset` sau lần suy luận đang chạy.
- `seq` là số nguyên không âm do client tăng dần; bridge chỉ phản hồi lại, không kiểm tính liên tục.

## Sai phiên bản

`v` khác 1 ở bất kỳ thông điệp nào (cả `hello`): bên nhận đóng `4426`. Không thương lượng phiên bản.

## Hình dạng cụm so với LeRobot 0.6.1

`PolicyServer._predict_action_chunk` (`lerobot/async_inference/policy_server.py`) trả `actions_per_chunk`
`TimedAction`, mỗi cái một vector `action_dim` sau post-processor, bước i có `timestep = i_0 + i`. Khung `actions`
mang đúng mảng đó (`steps = actions_per_chunk`), `tick` là `i_0`. Ảnh được bridge xử lý như
`raw_observation_to_observation`: HWC → CHW, nội suy bilinear về cỡ ảnh của policy, chia 255.
