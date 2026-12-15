// SPDX-License-Identifier: Apache-2.0
// Sinh cấu hình header cho host tĩnh từ tooling/security-headers.json.
// Dùng: node tooling/gen-host-headers.mjs vercel   → khối "headers" cho vercel.json
//       node tooling/gen-host-headers.mjs netlify  → nội dung file _headers (Netlify, Cloudflare Pages)
import { fileURLToPath } from 'node:url';

/**
 * @param {{ contentSecurityPolicy: Record<string, string[]>; permissionsPolicy: Record<string, string[]>; headers: Record<string, string> }} src
 * @returns {Record<string, string>}
 */
export function headersFrom(src) {
  return {
    'Content-Security-Policy': Object.entries(src.contentSecurityPolicy)
      .map(([d, v]) => [d, ...v].join(' '))
      .join('; '),
    'Permissions-Policy': Object.entries(src.permissionsPolicy)
      .map(([f, a]) => `${f}=(${a.join(' ')})`)
      .join(', '),
    ...src.headers,
  };
}

/** @param {string} format @param {Record<string, string>} headers */
export function render(format, headers) {
  if (format === 'vercel') {
    const list = Object.entries(headers).map(([key, value]) => ({ key, value }));
    return `${JSON.stringify({ headers: [{ source: '/(.*)', headers: list }] }, null, 2)}\n`;
  }
  if (format === 'netlify') {
    return `/*\n${Object.entries(headers)
      .map(([k, v]) => `  ${k}: ${v}`)
      .join('\n')}\n`;
  }
  throw new Error(`Định dạng không hỗ trợ: ${format} (vercel | netlify)`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Dùng đúng hàm của plugin để cấu hình host gồm cả FAIBOTIC_BRIDGE_HOSTS (giá trị sai thì dừng).
  const { securityHeaders } = await import('./vite-security-headers.ts');
  process.stdout.write(render(process.argv[2] ?? 'vercel', securityHeaders()));
}
