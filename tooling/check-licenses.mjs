// SPDX-License-Identifier: Apache-2.0
// Kiểm license dependency theo chính sách repo.
// - Dependency trực tiếp (dependencies của gói workspace): CHẶN nếu ngoài danh sách cho phép.
// - Dependency bắc cầu của bản phát hành: cảnh báo; riêng GPL/AGPL/LGPL thì CHẶN.
// - devDependencies (và cây con): chỉ cảnh báo.
// Dùng: node tooling/check-licenses.mjs [--input cây.json] [--notice-out file]
//   Không có --input thì đọc `pnpm ls -r --json --depth Infinity`.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Đọc JSON thành `unknown` để nơi gọi tự khai kiểu.
 * @param {string} text
 * @returns {unknown}
 */
const parseJson = (text) => JSON.parse(text);

export const ALLOWED = [
  'MIT',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  'Apache-2.0',
  'MPL-2.0',
  '0BSD',
];
const COPYLEFT = /^(A|L)?GPL-|^(A|L)?GPL$/i;

/**
 * Đánh giá một biểu thức SPDX: OR đạt nếu một vế đạt, AND đạt nếu mọi vế đạt.
 * @param {string} expr
 * @param {(id: string) => boolean} ok
 * @returns {boolean}
 */
export function spdxSatisfies(expr, ok) {
  const tokens = expr
    .replace(/[()]/g, (m) => ` ${m} `)
    .trim()
    .split(/\s+/);
  let i = 0;
  /** @returns {boolean} */
  function primary() {
    const t = tokens[i++];
    if (t === '(') {
      const v = orExpr();
      i++; // ')'
      return v;
    }
    const id = (t ?? '').replace(/\+$/, '');
    if (tokens[i] === 'WITH') i += 2; // bỏ qua ngoại lệ, chỉ xét license gốc
    return ok(id);
  }
  /** @returns {boolean} */
  function andExpr() {
    let v = primary();
    while (tokens[i] === 'AND') {
      i++;
      const r = primary();
      v = v && r;
    }
    return v;
  }
  /** @returns {boolean} */
  function orExpr() {
    let v = andExpr();
    while (tokens[i] === 'OR') {
      i++;
      const r = andExpr();
      v = v || r;
    }
    return v;
  }
  return orExpr();
}

/**
 * Đọc license khai trong package.json (license chuỗi, object, hoặc mảng licenses cũ).
 * @param {Record<string, unknown>} pkg
 * @returns {string}
 */
export function licenseOf(pkg) {
  const l = pkg.license;
  if (typeof l === 'string') return l;
  if (l && typeof l === 'object' && 'type' in l) return String(l.type);
  if (Array.isArray(pkg.licenses)) {
    return /** @type {unknown[]} */ (pkg.licenses)
      .map((x) => (x && typeof x === 'object' && 'type' in x ? String(x.type) : String(x)))
      .join(' OR ');
  }
  return 'UNKNOWN';
}

/**
 * @typedef {{ version?: string; path?: string; license?: string; dependencies?: Record<string, Dep> }} Dep
 * @typedef {{ name: string; path?: string; private?: boolean; dependencies?: Record<string, Dep>; devDependencies?: Record<string, Dep> }} Project
 * @typedef {{ level: 'error' | 'warn'; name: string; version: string; license: string; why: string }} Finding
 */

/**
 * @param {Project[]} projects kết quả `pnpm ls -r --json --depth Infinity`
 * @param {{ package: string; license: string }[]} exceptions
 * @returns {{ findings: Finding[]; prod: Map<string, string> }}
 */
export function evaluate(projects, exceptions) {
  /** @type {Finding[]} */
  const findings = [];
  /** @type {Map<string, string>} tên@phiên bản → license, cây phát hành */
  const prod = new Map();
  const seen = new Set();
  const excepted = (/** @type {string} */ name, /** @type {string} */ lic) =>
    exceptions.some((e) => e.package === name && e.license === lic);

  /** @param {Dep} dep */
  const readLicense = (dep) => {
    if (dep.license) return dep.license;
    const p = dep.path ? join(dep.path, 'package.json') : '';
    if (p && existsSync(p)) {
      return licenseOf(/** @type {Record<string, unknown>} */ (parseJson(readFileSync(p, 'utf8'))));
    }
    return 'UNKNOWN';
  };

  /**
   * @param {string} name @param {Dep} dep @param {'direct' | 'transitive' | 'dev'} kind @param {string} via
   */
  function visit(name, dep, kind, via) {
    const version = dep.version ?? '';
    if (version.startsWith('link:') || version.startsWith('workspace:')) return;
    const key = `${kind}:${name}@${version}`;
    if (seen.has(key)) return;
    seen.add(key);
    // Gói tuỳ chọn theo nền tảng không được cài trên máy này thì bỏ qua.
    if (!dep.license && dep.path && !existsSync(dep.path)) return;
    const license = readLicense(dep);
    if (kind !== 'dev') prod.set(`${name}@${version}`, license);
    const allowed = spdxSatisfies(license, (id) => ALLOWED.includes(id));
    if (!allowed && !excepted(name, license)) {
      const copyleft = spdxSatisfies(license, (id) => COPYLEFT.test(id));
      const level = kind === 'direct' || (kind === 'transitive' && copyleft) ? 'error' : 'warn';
      findings.push({ level, name, version, license, why: `${kind}, qua ${via}` });
    }
    for (const [n, d] of Object.entries(dep.dependencies ?? {})) {
      visit(n, d, kind === 'dev' ? 'dev' : 'transitive', via);
    }
  }

  for (const p of projects) {
    for (const [n, d] of Object.entries(p.dependencies ?? {})) visit(n, d, 'direct', p.name);
    for (const [n, d] of Object.entries(p.devDependencies ?? {})) visit(n, d, 'dev', p.name);
  }
  return { findings, prod };
}

function main() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const args = process.argv.slice(2);
  const opt = (/** @type {string} */ flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const input = opt('--input');
  const raw = input
    ? readFileSync(input, 'utf8')
    : execFileSync('pnpm', ['ls', '-r', '--json', '--depth', 'Infinity'], {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
      });
  const projects = /** @type {Project[]} */ (parseJson(raw));
  const exFile = /** @type {{ exceptions: { package: string; license: string }[] }} */ (
    parseJson(readFileSync(join(root, 'tooling/license-exceptions.json'), 'utf8'))
  );
  const { findings, prod } = evaluate(projects, exFile.exceptions);

  for (const f of findings) {
    const tag = f.level === 'error' ? 'CHẶN' : 'cảnh báo';
    console[f.level === 'error' ? 'error' : 'warn'](
      `check-licenses ${tag}: ${f.name}@${f.version} (${f.license}; ${f.why})`,
    );
  }
  const noticeOut = opt('--notice-out');
  if (noticeOut) {
    const lines = [...prod.entries()].sort().map(([k, l]) => `- ${k} (${l})`);
    writeFileSync(noticeOut, `Dependencies included in this release:\n\n${lines.join('\n')}\n`);
  }
  const errors = findings.filter((f) => f.level === 'error').length;
  if (errors > 0) process.exit(1);
  console.log(
    `check-licenses ok (${prod.size} gói trong bản phát hành, ${findings.length} cảnh báo)`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
