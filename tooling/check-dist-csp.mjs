// SPDX-License-Identifier: Apache-2.0
// Kiểm bản build Studio có chạy được dưới CSP của tooling/security-headers.json mà không cần nới:
// - chính sách: script-src không có 'unsafe-inline'/'unsafe-eval', có 'wasm-unsafe-eval' (ORT Web);
//   connect-src chỉ gồm host đã chốt cộng host bridge khai lúc build (FAIBOTIC_BRIDGE_HOSTS);
//   Permissions-Policy serial=(self), usb=();
// - index.html: không script inline, không thuộc tính on*=, không style inline, không thẻ meta CSP;
//   mọi src/href cùng origin (riêng icon `data:,` được img-src cho phép);
// - JS: không gọi eval/new Function/setTimeout(chuỗi) ngoài danh sách đã xét (CSP chặn khi thiếu 'unsafe-eval').
// Dùng: node tooling/check-dist-csp.mjs [thư mục dist]
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** connect-src đã chốt; thêm host phải sửa cả file nguồn và danh sách này. */
export const CONNECT_SRC_BASE = [
  "'self'",
  'https://huggingface.co',
  'https://*.hf.co',
  'wss://*.hf.jobs',
  'wss://*.ts.net',
  'ws://localhost:8765',
  'ws://127.0.0.1:8765',
];

/** Từ khoá nới lỏng không được xuất hiện ở bất kỳ directive nào. */
const UNSAFE = ["'unsafe-inline'", "'unsafe-eval'", "'unsafe-hashes'", "'strict-dynamic'"];

/**
 * Tách chuỗi CSP thành directive → danh sách nguồn.
 * @param {string} csp
 * @returns {Map<string, string[]>}
 */
export function parseCsp(csp) {
  /** @type {Map<string, string[]>} */
  const out = new Map();
  for (const part of csp.split(';')) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name) out.set(name.toLowerCase(), values);
  }
  return out;
}

/**
 * Lỗi của chính sách header (rỗng nếu đạt).
 * @param {Record<string, string>} headers tên header → giá trị
 * @param {readonly string[]} extraBridgeHosts host bridge thêm lúc build (đã qua parseBridgeHosts)
 * @returns {string[]}
 */
export function policyProblems(headers, extraBridgeHosts = []) {
  /** @type {string[]} */
  const out = [];
  const csp = parseCsp(headers['Content-Security-Policy'] ?? '');
  const get = (/** @type {string} */ d) => csp.get(d) ?? [];
  for (const [d, values] of csp) {
    for (const v of values) {
      if (UNSAFE.includes(v)) out.push(`${d}: có ${v}`);
      if (v === '*' || /^(?:https?|wss?):$/.test(v)) out.push(`${d}: nguồn trần ${v}`);
      if (v === 'data:' && d !== 'img-src') out.push(`${d}: data: chỉ cho img-src`);
      if (v === 'blob:' && d !== 'img-src' && d !== 'worker-src')
        out.push(`${d}: blob: chỉ cho img-src và worker-src`);
    }
  }
  const eq = (/** @type {string} */ d, /** @type {string[]} */ want) => {
    const got = get(d);
    if (got.length !== want.length || got.some((v, i) => v !== want[i]))
      out.push(`${d}: "${got.join(' ')}" khác "${want.join(' ')}"`);
  };
  eq('default-src', ["'self'"]);
  eq('script-src', ["'self'", "'wasm-unsafe-eval'"]);
  eq('object-src', ["'none'"]);
  eq('base-uri', ["'self'"]);
  eq('frame-ancestors', ["'none'"]);
  eq('worker-src', ["'self'", 'blob:']);
  for (const d of ['style-src', 'font-src', 'media-src']) {
    if (csp.has(d)) out.push(`${d}: không khai riêng, để theo default-src 'self'`);
  }
  if (get('img-src').some((v) => !["'self'", 'blob:', 'data:'].includes(v)))
    out.push(`img-src: chỉ nhận 'self' blob: data:, có "${get('img-src').join(' ')}"`);
  eq('connect-src', [
    ...CONNECT_SRC_BASE,
    ...extraBridgeHosts.filter((h) => !CONNECT_SRC_BASE.includes(h)),
  ]);
  const pp = (headers['Permissions-Policy'] ?? '').split(',').map((s) => s.trim());
  for (const want of ['serial=(self)', 'usb=()', 'camera=(self)'])
    if (!pp.includes(want)) out.push(`Permissions-Policy: thiếu ${want}`);
  for (const h of ['Cross-Origin-Opener-Policy', 'Cross-Origin-Embedder-Policy'])
    if (h in headers)
      out.push(`${h}: không bật (bài thử cross-origin isolation kết luận không cần)`);
  return out;
}

/**
 * Lỗi của index.html dưới CSP (rỗng nếu đạt).
 * @param {string} html
 * @returns {string[]}
 */
export function htmlProblems(html) {
  /** @type {string[]} */
  const out = [];
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attrs = m[1] ?? '';
    const body = (m[2] ?? '').trim();
    if (!/\bsrc\s*=/.test(attrs) && body !== '') out.push(`script inline: ${body.slice(0, 60)}`);
    if (/\btype\s*=\s*["']?importmap/i.test(attrs)) out.push('importmap inline');
  }
  for (const m of html.matchAll(/<[a-z][^>]*?\s(on[a-z]+)\s*=/gi))
    out.push(`thuộc tính ${m[1]} (handler inline)`);
  if (/<style\b/i.test(html)) out.push('thẻ <style> inline');
  if (/<[a-z][^>]*\sstyle\s*=/i.test(html)) out.push('thuộc tính style inline');
  if (/http-equiv\s*=\s*["']?content-security-policy/i.test(html))
    out.push('thẻ meta CSP: header là nguồn duy nhất, không khai thêm trong HTML');
  for (const m of html.matchAll(/\b(?:src|href)\s*=\s*["']([^"']*)["']/gi)) {
    const ref = m[1] ?? '';
    if (ref === 'data:,') continue;
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(ref)) out.push(`tài nguyên khác origin: ${ref}`);
  }
  return out;
}

/** Mẫu gọi cần 'unsafe-eval'. */
const EVAL_PATTERNS = [
  { name: 'eval(', re: /(?<![\w$.])eval\s*\(/g },
  { name: 'new Function(', re: /\bnew\s+Function\s*\(/g },
  { name: 'Function("…")', re: /(?<![\w$.]|\bnew\s+)Function\s*\(\s*["'`]/g },
  { name: 'setTimeout(chuỗi)', re: /\bset(?:Timeout|Interval)\s*\(\s*["'`]/g },
];

/**
 * Đếm chỗ gọi cần 'unsafe-eval' trong một file JS.
 * @param {string} code
 * @returns {{ name: string; count: number }[]}
 */
export function evalUses(code) {
  return EVAL_PATTERNS.map((p) => ({
    name: p.name,
    count: [...code.matchAll(p.re)].length,
  })).filter((u) => u.count > 0);
}

/**
 * Tìm mọi file .js/.mjs trong dist.
 * @param {string} dir
 * @returns {string[]} đường dẫn tương đối, dấu `/`
 */
function jsFiles(dir) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} d */
  const walk = (d) => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.m?js$/.test(e)) out.push(relative(dir, p).split(sep).join('/'));
    }
  };
  walk(dir);
  return out.sort();
}

/**
 * Chỗ gọi eval đã xét, theo regex tên file → số lần tối đa của từng mẫu. Rỗng: chưa có ngoại lệ nào.
 * Thêm ngoại lệ phải ghi lý do (vì sao đường đó không chạy dưới CSP, hoặc chạy được) ngay cạnh.
 * @type {{ file: RegExp; name: string; max: number; why: string }[]}
 */
export const EVAL_ALLOW = [];

/**
 * Kiểm toàn bộ dist.
 * @param {string} dist
 * @param {Record<string, string>} headers
 * @param {readonly string[]} extraBridgeHosts
 * @returns {string[]}
 */
export function checkDist(dist, headers, extraBridgeHosts = []) {
  const out = policyProblems(headers, extraBridgeHosts).map((p) => `header: ${p}`);
  const index = join(dist, 'index.html');
  if (!existsSync(index)) return [...out, `không có ${index}`];
  out.push(...htmlProblems(readFileSync(index, 'utf8')).map((p) => `index.html: ${p}`));
  for (const f of jsFiles(dist)) {
    for (const u of evalUses(readFileSync(join(dist, f), 'utf8'))) {
      const ok = EVAL_ALLOW.find((a) => a.file.test(f) && a.name === u.name && u.count <= a.max);
      if (!ok) out.push(`${f}: ${u.name} ×${u.count} cần 'unsafe-eval'`);
    }
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const dist = process.argv[2] ?? join(root, 'apps/studio/dist');
  if (!existsSync(dist)) {
    console.log(`check-dist-csp: bỏ qua, chưa có ${relative(root, dist)} (chưa build Studio)`);
  } else {
    const { securityHeaders, parseBridgeHosts, BRIDGE_HOSTS_ENV } =
      await import('./vite-security-headers.ts');
    const extra = parseBridgeHosts(process.env[BRIDGE_HOSTS_ENV]);
    const problems = checkDist(dist, securityHeaders(undefined, extra), extra);
    for (const p of problems) console.error(`check-dist-csp: ${p}`);
    if (problems.length > 0) process.exit(1);
    console.log(
      `check-dist-csp ok (${jsFiles(dist).length} file JS; host bridge thêm: ${extra.length === 0 ? 'không' : extra.join(', ')})`,
    );
  }
}
