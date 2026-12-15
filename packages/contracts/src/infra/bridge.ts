// SPDX-License-Identifier: Apache-2.0
// C13. Giao thức WebSocket giữa Studio (`RemotePolicyRuntime`, `packages/policy-remote`) và
// `services/policy-bridge` (Python). Đặc tả đầy đủ, bố cục byte và luật mã hoá: `bridge-protocol.md`
// cạnh file này. Bộ thông điệp mẫu (T6.0): `services/policy-bridge/protocol-fixtures/`.
//
// Tóm tắt:
// - Khung văn bản là JSON (thông điệp điều khiển); khung nhị phân là phong bì `BridgeBinaryHeader` +
//   payload (quan sát, cụm hành động). Mọi thông điệp có `v` = `BRIDGE_PROTOCOL_VERSION`; sai thì bên
//   nhận đóng kết nối bằng `BRIDGE_CLOSE.version_mismatch`.
// - Xác thực nằm trong thông điệp đầu (`hello`), không qua URL, header hay subprotocol. Trước khi xác thực
//   xong, bridge không gửi gì; kết nối không gửi `hello` hợp lệ trong `BRIDGE_AUTH_TIMEOUT_MS` bị đóng.
// - Khoá chia sẻ do lab đặt khi chạy bridge; bridge đổi khoá lấy token phiên HMAC hết hạn sau
//   `BRIDGE_TOKEN_TTL_S`. Token cũ dùng để nối lại mà không gửi lại khoá; hết hạn thì cần khoá.
// - Một phiên đã xác thực tại một thời điểm: phiên mới thay phiên cũ (phiên cũ đóng bằng
//   `BRIDGE_CLOSE.replaced`), để nối lại được ngay cả khi bridge chưa thấy kết nối cũ chết.
// - Cụm hành động theo C11 (`ActionChunk`): `steps` x `actionDim` float32, bước i ứng với tick `tick + i`;
//   cùng hình dạng với `PolicyServer._predict_action_chunk` của LeRobot 0.6.1 (`actions_per_chunk` bước,
//   sau post-processor, đơn vị LeRobot).
import type { PolicyErrorCode, PolicySpec } from '../data/policy.ts';

/** Phiên bản giao thức; đổi khi đổi bố cục hay ngữ nghĩa thông điệp. */
export const BRIDGE_PROTOCOL_VERSION = 1;

/** Đường dẫn WebSocket trên bridge. Không mang khoá hay token. */
export const BRIDGE_WS_PATH = '/ws';

/**
 * Host được nối bằng `ws://` (không TLS): chỉ bridge chạy cùng máy với trình duyệt; `[::1]` và địa chỉ LAN không có
 * trong đó. Chỉ trùng với `connect-src` mặc định của Studio ở cổng 8765 (`ws://localhost:8765`,
 * `ws://127.0.0.1:8765`): host trong danh sách này chưa đủ để trình duyệt cho nối. Cổng khác chỉ nối được khi bản
 * build thêm đúng mục đó qua `FAIBOTIC_BRIDGE_HOSTS`; bên nối kiểm cả cổng với `connect-src` của bản build.
 */
export const BRIDGE_LOCAL_HOSTS = ['localhost', '127.0.0.1'] as const;

/** Một host trong `BRIDGE_LOCAL_HOSTS`. */
export type BridgeLocalHost = (typeof BRIDGE_LOCAL_HOSTS)[number];

/**
 * URL WebSocket của bridge: `wss://<host>[:cổng]/ws`, hoặc `ws://localhost:<cổng>/ws`, `ws://127.0.0.1:<cổng>/ws`
 * (cổng ghi rõ). Không có user, mật khẩu, query hay fragment: khoá và token không bao giờ nằm trong URL. Kiểu này
 * chỉ chặn lỗi gõ nhầm lúc biên dịch; bên nối vẫn phải kiểm lúc chạy bằng `URL` (kiểu không loại được `?`, `#`,
 * `@` trong phần host). Host `wss://` còn phải có trong `connect-src` của bản build, không thì trình duyệt chặn.
 */
export type BridgeUrl =
  | `wss://${string}${typeof BRIDGE_WS_PATH}`
  | `ws://${BridgeLocalHost}:${number}${typeof BRIDGE_WS_PATH}`;

/** Đường dẫn kiểm sống (HTTP GET, trả `ok`); điểm HTTP duy nhất của bridge. */
export const BRIDGE_HEALTH_PATH = '/healthz';

/** Thời hạn gửi `hello` hợp lệ sau khi mở kết nối (ms); quá hạn thì bridge đóng `auth_timeout`. */
export const BRIDGE_AUTH_TIMEOUT_MS = 3000;

/** Cỡ tối đa của thông điệp trước khi xác thực xong (byte); lớn hơn thì bridge đóng 1009 (mã chuẩn RFC 6455). */
export const BRIDGE_HELLO_MAX_BYTES = 4096;

/** Cỡ tối đa của một thông điệp sau khi xác thực (byte), cả hai chiều; lớn hơn thì bên nhận đóng 1009. */
export const BRIDGE_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;

/** Cỡ tối đa phần đầu JSON trong khung nhị phân (byte). */
export const BRIDGE_MAX_HEADER_BYTES = 65536;

/** Thời hạn token phiên (giây): 8 giờ kể từ lúc cấp bằng khoá; nối lại bằng token không gia hạn. */
export const BRIDGE_TOKEN_TTL_S = 28800;

/** Độ dài tối thiểu của khoá chia sẻ (ký tự); khoá sinh bởi bridge dài 43 ký tự (32 byte ngẫu nhiên). */
export const BRIDGE_MIN_KEY_LENGTH = 24;

/**
 * Mã đóng WebSocket riêng của bridge (dải 4000–4999 dành cho ứng dụng). Lý do đóng luôn rỗng. Ngoài các mã này
 * dùng mã chuẩn RFC 6455: 1000 đóng bình thường, 1009 thông điệp quá cỡ, 1011 lỗi bất ngờ.
 */
export const BRIDGE_CLOSE = {
  /** Thông điệp sai dạng, sai loại, hoặc sai thứ tự. */
  protocol_error: 4400,
  /** Khoá sai, token sai hoặc hết hạn, hoặc thông điệp đầu không phải `hello`. */
  unauthorized: 4401,
  /** Không có `hello` hợp lệ trong `BRIDGE_AUTH_TIMEOUT_MS`. */
  auth_timeout: 4408,
  /** Phiên khác đã xác thực và thay phiên này. */
  replaced: 4409,
  /** Token của phiên hết hạn trong lúc đang nối; nối lại bằng khoá. */
  session_expired: 4410,
  /** `v` khác `BRIDGE_PROTOCOL_VERSION`. */
  version_mismatch: 4426,
  /** Quá nhiều kết nối chưa xác thực: kết nối chờ lâu nhất bị đóng để nhường chỗ. */
  overloaded: 4429,
  /** Bridge lỗi nội bộ (ví dụ nạp policy lỗi). */
  server_error: 4500,
} as const;

/** Tên một mã đóng của bridge. */
export type BridgeCloseReason = keyof typeof BRIDGE_CLOSE;

/** Cách mã hoá ảnh trong `obs`: JPEG, PNG (mặc định, không mất dữ liệu; C11), hoặc RGB8 thô HWC. */
export const BRIDGE_IMAGE_ENCODINGS = ['jpeg', 'png', 'raw'] as const;

/** Một cách mã hoá ảnh. */
export type BridgeImageEncoding = (typeof BRIDGE_IMAGE_ENCODINGS)[number];

/** Mã lỗi bridge trả trong thông điệp `error` (sau khi xác thực); trùng mã C11 để client ném thẳng. */
export const BRIDGE_ERROR_CODES = [
  'policy.shape_mismatch',
  'policy.inference_failed',
  'policy.busy',
] as const satisfies readonly PolicyErrorCode[];

/** Một mã lỗi trong thông điệp `error`. */
export type BridgeErrorCode = (typeof BRIDGE_ERROR_CODES)[number];

/** Client → bridge, khung văn bản, thông điệp đầu tiên: xác thực bằng khoá chia sẻ. */
export type BridgeHelloKey = {
  readonly type: 'hello';
  readonly v: number;
  readonly key: string;
};

/** Client → bridge, khung văn bản, thông điệp đầu tiên: nối lại bằng token phiên. */
export type BridgeHelloToken = {
  readonly type: 'hello';
  readonly v: number;
  readonly token: string;
};

/** Thông điệp đầu tiên của client: đúng một trong `key` hoặc `token`. */
export type BridgeHello = BridgeHelloKey | BridgeHelloToken;

/** Bridge → client, khung văn bản: xác thực xong; kèm token phiên và chữ ký policy (C11). */
export type BridgeWelcome = {
  readonly type: 'welcome';
  readonly v: number;
  /** Token phiên; dạng do bridge định, client coi là chuỗi mờ, chỉ giữ trong bộ nhớ. */
  readonly token: string;
  /** Mốc hết hạn token, ms Unix theo đồng hồ bridge. */
  readonly expiresAtMs: number;
  readonly spec: PolicySpec;
  /** Cỡ tối đa của một thông điệp sau xác thực mà bridge nhận. */
  readonly maxMessageBytes: number;
};

/** Client → bridge, khung văn bản: xoá trạng thái policy giữa hai episode (C11 `reset`). */
export type BridgeReset = { readonly type: 'reset'; readonly v: number; readonly seq: number };

/** Bridge → client, khung văn bản: đã xoá trạng thái. */
export type BridgeResetOk = { readonly type: 'reset_ok'; readonly v: number; readonly seq: number };

/** Client → bridge, khung văn bản: kiểm kết nối còn sống (trình duyệt không gửi được khung ping). */
export type BridgePing = { readonly type: 'ping'; readonly v: number; readonly seq: number };

/** Bridge → client, khung văn bản: trả lời `ping` cùng `seq`. */
export type BridgePong = { readonly type: 'pong'; readonly v: number; readonly seq: number };

/** Bridge → client, khung văn bản: lỗi của một yêu cầu; kết nối vẫn mở. Không chứa khoá hay token. */
export type BridgeError = {
  readonly type: 'error';
  readonly v: number;
  /** `seq` của yêu cầu gây lỗi. */
  readonly seq: number;
  readonly code: BridgeErrorCode;
  /** Mô tả cho log, không hiện cho người dùng. */
  readonly message: string;
};

/** Một ảnh trong phần đầu của `obs`; byte ảnh nằm trong payload theo đúng thứ tự mảng. */
export type BridgeImageHeader = {
  /** `PolicyCameraSpec.name`. */
  readonly name: string;
  readonly encoding: BridgeImageEncoding;
  readonly width: number;
  readonly height: number;
  /** Số byte của ảnh trong payload. */
  readonly bytes: number;
};

/** Phần đầu khung nhị phân `obs` (client → bridge): một quan sát C11. */
export type BridgeObsHeader = {
  readonly type: 'obs';
  readonly v: number;
  readonly seq: number;
  readonly tick: number;
  /** `Observation.tMs`, làm tròn 3 chữ số thập phân. */
  readonly tMs: number;
  /** Số phần tử float32 của state ở đầu payload. */
  readonly state: number;
  readonly images: readonly BridgeImageHeader[];
  /** Câu lệnh ngôn ngữ; chỉ có khi policy cần (`PolicySpec.needsTask`). */
  readonly task?: string;
};

/** Phần đầu khung nhị phân `actions` (bridge → client): một cụm C11, payload `steps * actionDim` float32. */
export type BridgeActionsHeader = {
  readonly type: 'actions';
  readonly v: number;
  /** `seq` của `obs` mà cụm này trả lời. */
  readonly seq: number;
  readonly tick: number;
  readonly steps: number;
  readonly actionDim: number;
  /** Thời gian chuẩn bị, pre-processor, suy luận và post-processor trên bridge (ms), làm tròn 3 chữ số. */
  readonly inferenceMs: number;
};

/** Phần đầu của một khung nhị phân. */
export type BridgeBinaryHeader = BridgeObsHeader | BridgeActionsHeader;

/** Thông điệp văn bản client gửi. */
export type BridgeClientText = BridgeHello | BridgeReset | BridgePing;

/** Thông điệp văn bản bridge gửi. */
export type BridgeServerText = BridgeWelcome | BridgeResetOk | BridgePong | BridgeError;

/** Một thông điệp văn bản bất kỳ. */
export type BridgeTextMessage = BridgeClientText | BridgeServerText;

/** Bốn byte đầu của mọi khung nhị phân: ASCII `FBR1`. */
export const BRIDGE_BINARY_MAGIC = 'FBR1';
