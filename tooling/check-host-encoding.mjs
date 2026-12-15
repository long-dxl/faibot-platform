// SPDX-License-Identifier: Apache-2.0
// Kiểm host preview/phát hành nén brotli cho .wasm và trả đúng content-type.
// Dùng: node tooling/check-host-encoding.mjs <URL đầy đủ tới một file .wasm>
import { fileURLToPath } from 'node:url';

/**
 * @param {string} url
 * @returns {Promise<{ ok: boolean; encoding: string | null; type: string | null; status: number }>}
 */
export async function checkWasmEncoding(url) {
  const res = await fetch(url, { headers: { 'accept-encoding': 'br, gzip' } });
  await res.arrayBuffer();
  const encoding = res.headers.get('content-encoding');
  const type = res.headers.get('content-type');
  const ok = res.ok && encoding === 'br' && (type ?? '').startsWith('application/wasm');
  return { ok, encoding, type, status: res.status };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const url = process.argv[2];
  if (!url) {
    console.error('Dùng: node tooling/check-host-encoding.mjs <URL .wasm>');
    process.exit(2);
  }
  const r = await checkWasmEncoding(url);
  console.log(
    `${r.ok ? 'ok' : 'LỖI'}: HTTP ${r.status}, content-encoding=${r.encoding}, content-type=${r.type}`,
  );
  process.exit(r.ok ? 0 : 1);
}
