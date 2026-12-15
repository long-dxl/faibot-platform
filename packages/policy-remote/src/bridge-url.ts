// SPDX-License-Identifier: Apache-2.0
// Kiểm URL bridge lúc chạy (C13 `BridgeUrl`, mục duyệt 3.14). Kiểu `BridgeUrl` chỉ là template literal nên rộng
// hơn `connect-src` của Studio; hàm này siết lại bằng `URL` và so với danh sách `connect-src` của bản build.
// Lỗi trả về không chứa URL (URL sai có thể mang query bí mật), chỉ nêu lý do.
import {
  BRIDGE_LOCAL_HOSTS,
  BRIDGE_WS_PATH,
  type BridgeUrl,
  type ContractError,
} from '@faibotic/contracts';

/**
 * Các mục `ws:`/`wss:` trong `connect-src` mặc định của Studio (`tooling/security-headers.json`; test khoá trùng).
 * Bản build có `FAIBOTIC_BRIDGE_HOSTS` thì truyền danh sách đầy đủ của bản đó cho `checkBridgeUrl`.
 */
export const BRIDGE_CONNECT_SRC_DEFAULT = [
  'wss://*.hf.jobs',
  'wss://*.ts.net',
  'ws://localhost:8765',
  'ws://127.0.0.1:8765',
] as const;

/** Lý do từ chối một URL bridge (`detail.reason`). */
export type BridgeUrlRejectReason =
  /** `URL` không đọc được (kể cả cổng ngoài 0–65535 hay không phải số). */
  | 'malformed'
  /** Có user hoặc mật khẩu trong URL. */
  | 'userinfo'
  | 'query'
  | 'fragment'
  /** Đường dẫn khác `/ws`. */
  | 'path'
  /** Không ở dạng chuẩn của `URL`: chữ hoa, cổng có số 0 đầu hoặc cổng mặc định ghi rõ, IPv4 viết tắt… */
  | 'not_canonical'
  | 'trailing_dot'
  /** Nhãn rỗng trong host (`.a.b`, `a..b`): `*.a.b` của CSP không được khớp nhầm. */
  | 'empty_label'
  | 'ipv6'
  /** Cổng 0, hoặc `ws://` không ghi cổng. */
  | 'port'
  /** Không phải `wss:`, hoặc `ws:` tới host ngoài `BRIDGE_LOCAL_HOSTS`. */
  | 'scheme'
  /** Không khớp mục nào của `connect-src`: trình duyệt sẽ chặn. */
  | 'not_allowed';

/** Lỗi kiểm URL bridge; mã theo hợp đồng `loadRemotePolicy` (C5). Không chứa URL. */
export interface BridgeUrlProblem extends ContractError {
  readonly code: 'runtime.invalid_argument';
  readonly retryable: false;
  readonly detail: { readonly field: 'url'; readonly reason: BridgeUrlRejectReason };
}

const MESSAGES: Record<BridgeUrlRejectReason, string> = {
  malformed: 'URL bridge sai dạng',
  userinfo: 'URL bridge không được mang user hay mật khẩu',
  query: 'URL bridge không được mang query',
  fragment: 'URL bridge không được mang fragment',
  path: `đường dẫn bridge phải là ${BRIDGE_WS_PATH}`,
  not_canonical: 'URL bridge phải viết chữ thường, ở dạng chuẩn',
  trailing_dot: 'host bridge không được có dấu chấm cuối',
  empty_label: 'host bridge có nhãn rỗng',
  ipv6: 'host bridge không được là địa chỉ IPv6',
  port: 'cổng bridge phải là số 1–65535; ws:// phải ghi cổng',
  scheme: 'chỉ nhận wss://, hoặc ws:// tới localhost, 127.0.0.1',
  not_allowed: 'host bridge không có trong connect-src của bản build',
};

function problem(reason: BridgeUrlRejectReason): BridgeUrlProblem {
  return {
    code: 'runtime.invalid_argument',
    message: MESSAGES[reason],
    retryable: false,
    detail: { field: 'url', reason },
  };
}

const DEFAULT_PORT: Record<string, string> = { 'ws:': '80', 'wss:': '443' };
const SOURCE = /^(wss?:)\/\/(\*\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::([0-9]{1,5}))?$/;

/** Một mục `connect-src` có khớp URL đã kiểm không; theo luật so nguồn của CSP (scheme, host, cổng). */
function matchesSource(u: URL, source: string): boolean {
  const m = SOURCE.exec(source);
  if (m === null) return false; // `'self'`, https:, mục lạ: không cho WebSocket tới bridge
  const [, scheme, wildcard, host, port] = m;
  if (scheme !== u.protocol) return false;
  // `URL` bỏ cổng mặc định, nên so cổng của mục sau khi bỏ cổng mặc định.
  const want = port === undefined || port === DEFAULT_PORT[scheme] ? '' : port;
  if (want !== u.port) return false;
  // CSP: `*.a.b` khớp mọi tên con của `a.b` (một hay nhiều nhãn), không khớp chính `a.b`.
  return wildcard === undefined ? u.hostname === host : u.hostname.endsWith(`.${host}`);
}

/**
 * Kiểm URL bridge lúc chạy; trả `null` nếu dùng được, không thì lỗi `runtime.invalid_argument` (`detail.field =
 * 'url'`, `detail.reason`). `connectSrc`: các mục `connect-src` của bản build (mục không phải `ws:`/`wss:` bị bỏ
 * qua); mặc định `BRIDGE_CONNECT_SRC_DEFAULT`.
 */
export function checkBridgeUrl(
  url: string,
  connectSrc: readonly string[] = BRIDGE_CONNECT_SRC_DEFAULT,
): BridgeUrlProblem | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return problem('malformed');
  }
  if (u.username !== '' || u.password !== '') return problem('userinfo');
  if (u.search !== '') return problem('query');
  if (u.hash !== '') return problem('fragment');
  if (u.pathname !== BRIDGE_WS_PATH) return problem('path');
  if (u.href !== url) return problem('not_canonical');
  if (u.hostname.endsWith('.')) return problem('trailing_dot');
  if (u.hostname.split('.').includes('')) return problem('empty_label');
  if (u.hostname.startsWith('[')) return problem('ipv6');
  if (u.port !== '' && Number(u.port) < 1) return problem('port'); // > 65535 thì `URL` đã ném
  if (u.protocol === 'ws:') {
    if (!(BRIDGE_LOCAL_HOSTS as readonly string[]).includes(u.hostname)) return problem('scheme');
    if (u.port === '') return problem('port');
  } else if (u.protocol !== 'wss:') {
    return problem('scheme');
  }
  if (!connectSrc.some((s) => matchesSource(u, s))) return problem('not_allowed');
  return null;
}

/** Thu hẹp chuỗi thành `BridgeUrl` sau khi kiểm lúc chạy (cùng luật `checkBridgeUrl`). */
export function isBridgeUrl(
  url: string,
  connectSrc: readonly string[] = BRIDGE_CONNECT_SRC_DEFAULT,
): url is BridgeUrl {
  return checkBridgeUrl(url, connectSrc) === null;
}
