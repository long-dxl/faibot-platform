// SPDX-License-Identifier: Apache-2.0
// Platform bản dùng thử (web đặt tại faibotic.com/platform/app/): biến build `PLATFORM_APP=1`.
// - base `/platform/app/`; `import.meta.env.VITE_PLATFORM_APP` = "1" để Studio bật chế độ dùng thử;
// - ép rỗng client ID OAuth và repo kịch bản train: bản dùng thử không đăng nhập Hugging Face, không tạo job;
// - kèm policy mẫu (`tools/export-onnx/tiny`, model tí hon không train) ở `demo/policy-mau/`;
// - header riêng: connect-src chỉ chính origin, serial=() (chỉ robot ảo), frame-ancestors 'self'.
// apps/studio/vite.config.ts gọi `platformAppEnabled()` và `platformApp()`; không đặt biến thì không đổi gì.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import source from './security-headers.json' with { type: 'json' };
import {
  BRIDGE_HOSTS_ENV,
  securityHeaders,
  type SecurityHeadersSource,
} from './vite-security-headers.ts';

/** Tên biến build bật bản dùng thử. */
export const PLATFORM_APP_ENV = 'PLATFORM_APP';

/** Đường dẫn web đặt bản dùng thử. */
export const PLATFORM_APP_BASE = '/platform/app/';

/** Nơi đặt policy mẫu trong bản build (tương đối với base). */
export const SAMPLE_POLICY_DIR = 'demo/policy-mau';

/** File của policy mẫu: tên trong bản build → file nguồn. */
export const SAMPLE_POLICY_FILES: Readonly<Record<string, string>> = {
  'model.onnx': '../tools/export-onnx/tiny/tiny-act.onnx',
  'model.policy.json': '../tools/export-onnx/tiny/tiny-act.policy.json',
};

/** Bật bản dùng thử khi `PLATFORM_APP=1`; giá trị khác `0`/rỗng là lỗi để không build nhầm. */
export function platformAppEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  const v = env[PLATFORM_APP_ENV];
  if (v === undefined || v === '' || v === '0') return false;
  if (v !== '1') throw new Error(`${PLATFORM_APP_ENV} chỉ nhận 1 hoặc 0, nhận "${v}"`);
  if ((env[BRIDGE_HOSTS_ENV] ?? '') !== '')
    throw new Error(`${PLATFORM_APP_ENV}=1: bản dùng thử không nối bridge, bỏ ${BRIDGE_HOSTS_ENV}`);
  if (env['VITE_STUDIO_RUNTIME'] === 'fake')
    throw new Error(`${PLATFORM_APP_ENV}=1 dùng runtime thật với robot ảo, bỏ VITE_STUDIO_RUNTIME`);
  return true;
}

/**
 * Nguồn header của bản dùng thử, dựng từ security-headers.json: connect-src chỉ `'self'` (không Hugging Face, không
 * bridge); trang web cùng origin được nhúng bằng iframe (frame-ancestors 'self'); serial=() và usb=() vì bản dùng thử
 * chỉ chạy robot ảo; camera=(self) cho camera thật của máy (ảnh không rời trình duyệt).
 */
export function platformAppSource(base: SecurityHeadersSource = source): SecurityHeadersSource {
  return {
    contentSecurityPolicy: {
      ...base.contentSecurityPolicy,
      'connect-src': ["'self'"],
      'frame-ancestors': ["'self'"],
    },
    permissionsPolicy: { ...base.permissionsPolicy, serial: [], usb: [], camera: ['self'] },
    // Không COOP/COEP: như bản thường (bài thử cross-origin isolation kết luận không cần).
    headers: { ...base.headers },
  };
}

/** Header web phải đặt cho `/platform/app/` (cũng là header của `vite preview` bản dùng thử). */
export function platformAppHeaders(): Record<string, string> {
  return securityHeaders(platformAppSource(), []);
}

/** Plugin Vite của bản dùng thử. Chỉ thêm vào khi `platformAppEnabled()`. */
export function platformApp(): Plugin {
  return {
    name: 'faibotic-platform-app',
    config() {
      return {
        base: PLATFORM_APP_BASE,
        define: {
          'import.meta.env.VITE_PLATFORM_APP': JSON.stringify('1'),
          // Không mang client ID OAuth hay repo kịch bản dù môi trường build có đặt.
          'import.meta.env.VITE_HF_OAUTH_CLIENT_ID': JSON.stringify(''),
          'import.meta.env.VITE_TRAIN_SCRIPTS': JSON.stringify(''),
        },
      };
    },
    configResolved(config) {
      config.logger.info(
        `[platform-app] bản dùng thử: base ${PLATFORM_APP_BASE}, connect-src 'self', robot ảo`,
      );
    },
    generateBundle() {
      for (const [name, rel] of Object.entries(SAMPLE_POLICY_FILES)) {
        this.emitFile({
          type: 'asset',
          fileName: `${SAMPLE_POLICY_DIR}/${name}`,
          source: readFileSync(fileURLToPath(new URL(rel, import.meta.url))),
        });
      }
    },
  };
}
