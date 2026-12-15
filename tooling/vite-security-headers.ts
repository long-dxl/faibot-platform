// SPDX-License-Identifier: Apache-2.0
// Plugin Vite gắn header bảo mật (CSP, Permissions-Policy) lấy từ tooling/security-headers.json.
// apps/studio/vite.config.ts chỉ cần: plugins: [viteSecurityHeaders()]
// Host bridge thêm cho từng bản triển khai (Cloudflare Tunnel, tên miền riêng của lab): biến môi trường
// FAIBOTIC_BRIDGE_HOSTS lúc build, ví dụ `wss://bridge.lab.example.edu,wss://*.tunnel.example.org`.
import type { Plugin } from 'vite';
import bridgeDefaults from './bridge-defaults.json' with { type: 'json' };
import source from './security-headers.json' with { type: 'json' };

/** Cấu trúc của security-headers.json. */
export interface SecurityHeadersSource {
  contentSecurityPolicy: Record<string, string[]>;
  permissionsPolicy: Record<string, string[]>;
  headers: Record<string, string>;
}

/** Ghép CSP thành chuỗi header. */
export function cspString(csp: Record<string, string[]>): string {
  return Object.entries(csp)
    .map(([directive, values]) => [directive, ...values].join(' '))
    .join('; ');
}

/** Ghép Permissions-Policy: `self` → `(self)`, rỗng → `()`. */
export function permissionsPolicyString(pp: Record<string, string[]>): string {
  return Object.entries(pp)
    .map(([feature, allow]) => `${feature}=(${allow.join(' ')})`)
    .join(', ');
}

/** Cổng mặc định của policy-bridge khi chạy cùng máy với trình duyệt (ws://localhost). */
export const BRIDGE_LOCAL_PORT: number = bridgeDefaults.localPort;

/** Tên biến môi trường khai host bridge thêm lúc build. */
export const BRIDGE_HOSTS_ENV = 'FAIBOTIC_BRIDGE_HOSTS';

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const HOST = new RegExp(`^${LABEL}(?:\\.${LABEL})+$`);
const LOCAL_WS = /^ws:\/\/(?:localhost|127\.0\.0\.1)(?::(.+))?$/;

/** Cổng hợp lệ: số 1–65535, không có số 0 đứng đầu. */
export function isValidPort(p: string): boolean {
  return /^[1-9]\d{0,4}$/.test(p) && Number(p) <= 65535;
}

/**
 * Hậu tố dùng chung: ai cũng tạo được tên con dưới các miền này (trang tĩnh, tunnel miễn phí, PaaS),
 * nên wildcard nằm dưới chúng mở cửa cho host của người khác. Chỉ chặn wildcard; tên cụ thể vẫn nhận.
 */
export const SHARED_HOST_SUFFIXES = [
  'github.io',
  'pages.dev',
  'vercel.app',
  'netlify.app',
  'trycloudflare.com',
  'ngrok.io',
  'ngrok-free.app',
  'herokuapp.com',
  'web.app',
  'firebaseapp.com',
  'workers.dev',
] as const;

/** Lý do từ chối một mục `wss://…`, hoặc `null` nếu hợp lệ. */
function wssProblem(item: string): string | null {
  const rest = item.slice('wss://'.length);
  const colon = rest.indexOf(':');
  const hostPart = colon === -1 ? rest : rest.slice(0, colon);
  const portPart = colon === -1 ? null : rest.slice(colon + 1);
  if (portPart !== null && !isValidPort(portPart))
    return 'cổng phải là số 1–65535, không có số 0 đầu';
  const wildcard = hostPart.startsWith('*.');
  const base = wildcard ? hostPart.slice(2) : hostPart;
  if (!HOST.test(base)) return 'không đúng dạng wss://<host>[:cổng] (chữ thường, không đường dẫn)';
  if (wildcard) {
    // `*.` trên tên miền 2 nhãn (`*.example.edu`, `*.co.uk`) quá rộng: phải ≥ 3 nhãn, ví dụ `*.lab.example.edu`.
    if (base.split('.').length < 3) return '`*.` phải đứng trên tên miền ít nhất 3 nhãn';
    const shared = SHARED_HOST_SUFFIXES.find((s) => base === s || base.endsWith(`.${s}`));
    if (shared !== undefined) return `\`*.\` dưới miền dùng chung ${shared}`;
  }
  return null;
}

/** Lý do từ chối một mục `ws://localhost…`/`ws://127.0.0.1…`, hoặc `null` nếu hợp lệ. */
function localProblem(item: string): string | null {
  const port = LOCAL_WS.exec(item)?.[1];
  if (port === undefined || port === '*')
    return '`ws://localhost` phải ghi cổng cụ thể, không nhận `:*`';
  return isValidPort(port) ? null : 'cổng phải là số 1–65535, không có số 0 đầu';
}

/**
 * Đọc danh sách host bridge thêm (cách nhau bằng dấu phẩy). Rỗng hoặc không đặt thì trả mảng rỗng.
 * Chỉ nhận `wss://<host>` (host cụ thể, hoặc `*.` trên tên miền ≥ 3 nhãn không thuộc miền dùng chung)
 * và `ws://localhost:<cổng>`, `ws://127.0.0.1:<cổng>` (cổng cụ thể). Ném lỗi với mọi giá trị khác, kể cả có khoảng trắng hay `;`
 * (chống chèn directive).
 */
export function parseBridgeHosts(raw: string | undefined): string[] {
  if (raw === undefined || raw === '') return [];
  const out: string[] = [];
  for (const item of raw.split(',')) {
    const why =
      item === ''
        ? 'mục rỗng'
        : /[\s;,'"]/.test(item)
          ? 'có khoảng trắng, dấu chấm phẩy hoặc dấu nháy'
          : item === '*' || item === 'wss:' || item === 'wss://*'
            ? '`*` trần hoặc scheme trần'
            : LOCAL_WS.test(item)
              ? localProblem(item)
              : item.startsWith('ws://')
                ? '`ws://` chỉ cho localhost'
                : !item.startsWith('wss://')
                  ? 'chỉ nhận wss://'
                  : wssProblem(item);
    if (why !== null) throw new Error(`${BRIDGE_HOSTS_ENV}: "${item}" bị từ chối: ${why}`);
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

/** Toàn bộ header bảo mật dạng tên → giá trị; host bridge thêm mặc định đọc từ biến môi trường. */
export function securityHeaders(
  src: SecurityHeadersSource = source,
  extraBridgeHosts: readonly string[] = parseBridgeHosts(process.env[BRIDGE_HOSTS_ENV]),
): Record<string, string> {
  const base = src.contentSecurityPolicy['connect-src'] ?? [];
  const connect = [...base, ...extraBridgeHosts.filter((h) => !base.includes(h))];
  return {
    'Content-Security-Policy': cspString({ ...src.contentSecurityPolicy, 'connect-src': connect }),
    'Permissions-Policy': permissionsPolicyString(src.permissionsPolicy),
    ...src.headers,
  };
}

/** Tuỳ chọn của plugin. */
export interface ViteSecurityHeadersOptions {
  /**
   * Gắn cả cho `vite dev`. Mặc định tắt: React Fast Refresh chèn script inline nên CSP chặt làm hỏng dev.
   * Bản preview và bản build trên host luôn có header.
   */
  dev?: boolean;
  /** Header thay cho bộ mặc định (bản dùng thử `PLATFORM_APP=1`: `platformAppHeaders()` ở tooling/platform-app.ts). */
  headers?: Record<string, string>;
}

/** Plugin Vite gắn header cho `vite preview` (và `vite dev` nếu bật). */
export function viteSecurityHeaders(options: ViteSecurityHeadersOptions = {}): Plugin {
  const headers = options.headers ?? securityHeaders();
  type Next = () => void;
  type Res = { setHeader(name: string, value: string): unknown };
  const middleware = (_req: unknown, res: Res, next: Next): void => {
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
    next();
  };
  return {
    name: 'faibotic-security-headers',
    // Build in ra host bridge thêm để người phát hành thấy rõ bản này mở thêm gì.
    configResolved(config) {
      if (options.headers !== undefined) return;
      const extra = parseBridgeHosts(process.env[BRIDGE_HOSTS_ENV]);
      config.logger.info(
        extra.length === 0
          ? `[security-headers] ${BRIDGE_HOSTS_ENV}: không có host bridge thêm`
          : `[security-headers] ${BRIDGE_HOSTS_ENV}: thêm ${extra.join(', ')}`,
      );
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
    configureServer(server) {
      if (options.dev === true) server.middlewares.use(middleware);
    },
  };
}
