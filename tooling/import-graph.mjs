// SPDX-License-Identifier: Apache-2.0
// Đồ thị import tĩnh của Studio, đi từ mã nguồn: thư viện nào bị kéo vào phần tải ban đầu.
// Chỉ theo `import`/`export … from` tĩnh (bỏ `import type`); `import()`, `new Worker(new URL(…))`
// và hậu tố `?url`/`?worker` là ranh giới tải lười nên dừng ở đó. Gói workspace được đi tiếp theo
// `exports` trong package.json (và cũng ghi tên để luật cấm được gói workspace); gói ngoài chỉ ghi tên,
// không đi vào.
// Dùng: node tooling/import-graph.mjs [--root <repo>]  → kiểm các luật `forbidStatic` trong tooling/bundle-budget.json.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/**
 * Đọc JSON thành `unknown` để nơi gọi tự khai kiểu.
 * @param {string} text
 * @returns {unknown}
 */
const parseJson = (text) => JSON.parse(text);

const EXT = ['.ts', '.tsx', '.mts', '.js', '.mjs', '.jsx'];

/**
 * Các import tĩnh có giá trị (không phải `import type`) của một file nguồn.
 * @param {string} file
 * @returns {string[]}
 */
export function staticImports(file) {
  const text = readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
  /** @type {string[]} */
  const out = [];
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st)) {
      if (st.importClause?.isTypeOnly) continue;
      if (ts.isStringLiteral(st.moduleSpecifier)) out.push(st.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(st) && st.moduleSpecifier) {
      if (st.isTypeOnly) continue;
      if (ts.isStringLiteral(st.moduleSpecifier)) out.push(st.moduleSpecifier.text);
    }
  }
  return out;
}

/** @param {string} p */
function resolveFile(p) {
  if (existsSync(p) && statSync(p).isFile()) return p;
  for (const e of EXT) if (existsSync(p + e)) return p + e;
  // Mã nguồn TS hay viết `./a.js` cho file `./a.ts`.
  const m = /\.(m?js|jsx)$/.exec(p);
  if (m)
    for (const e of EXT)
      if (existsSync(p.slice(0, -m[0].length) + e)) return p.slice(0, -m[0].length) + e;
  for (const e of EXT) if (existsSync(join(p, `index${e}`))) return join(p, `index${e}`);
  return undefined;
}

/**
 * Tên gói của một specifier trần: `a/b` → `a`, `@s/a/b` → `@s/a`.
 * @param {string} spec
 */
export function packageName(spec) {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? spec);
}

/**
 * @param {unknown} target
 * @returns {string | undefined}
 */
function exportTarget(target) {
  if (typeof target === 'string') return target;
  if (target && typeof target === 'object') {
    const t = /** @type {Record<string, unknown>} */ (target);
    for (const k of ['import', 'browser', 'default']) {
      const r = exportTarget(t[k]);
      if (r) return r;
    }
  }
  return undefined;
}

/**
 * Đi đồ thị import tĩnh từ các file vào.
 * @param {string} root gốc repo
 * @param {string[]} entries file vào (tuyệt đối)
 * @param {Record<string, string>} workspace tên gói workspace → thư mục (tương đối với root)
 * @returns {{ files: Set<string>; externals: Map<string, string> }} file đã đi qua; gói (ngoài hoặc workspace) → file đầu tiên import nó
 */
export function walkStatic(root, entries, workspace) {
  /** @type {Set<string>} */
  const files = new Set();
  /** @type {Map<string, string>} */
  const externals = new Map();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.pop();
    if (!file || files.has(file)) continue;
    files.add(file);
    for (const spec of staticImports(file)) {
      if (/\?(url|worker|raw|inline)\b/.test(spec)) continue;
      /** @type {string | undefined} */
      let next;
      if (spec.startsWith('.') || spec.startsWith('/')) {
        next = resolveFile(resolve(dirname(file), spec));
      } else {
        const name = packageName(spec);
        const dir = workspace[name];
        if (dir !== undefined && !externals.has(name)) {
          externals.set(name, relative(root, file).split(sep).join('/'));
        }
        if (dir === undefined) {
          if (!spec.startsWith('node:') && !externals.has(name)) {
            externals.set(name, relative(root, file).split(sep).join('/'));
          }
          continue;
        }
        const pkg = /** @type {{ exports?: Record<string, unknown> | string }} */ (
          parseJson(readFileSync(join(root, dir, 'package.json'), 'utf8'))
        );
        const sub = spec === name ? '.' : `.${spec.slice(name.length)}`;
        const map = typeof pkg.exports === 'string' ? { '.': pkg.exports } : (pkg.exports ?? {});
        const target = exportTarget(map[sub]);
        if (!target) throw new Error(`${spec}: ${name} không xuất "${sub}"`);
        next = resolveFile(join(root, dir, target));
      }
      if (next && !next.includes(`${sep}node_modules${sep}`)) queue.push(next);
    }
  }
  return { files, externals };
}

/**
 * File vào của một trang HTML: các `<script type="module" src>`.
 * @param {string} htmlFile
 * @returns {string[]}
 */
export function htmlEntries(htmlFile) {
  const html = readFileSync(htmlFile, 'utf8');
  /** @type {string[]} */
  const out = [];
  for (const m of html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>/g)) {
    const src = m[1] ?? '';
    if (/^https?:/.test(src)) continue;
    out.push(join(dirname(htmlFile), src.replace(/^\//, '')));
  }
  return out;
}

/**
 * @typedef {{ name: string; entry: string; packages: string[] }} ForbidRule
 */

/**
 * Kiểm một luật: các gói cấm không có trong đồ thị tĩnh từ `entry` (HTML hoặc file nguồn).
 * Entry chưa tồn tại thì bỏ qua (trả `skipped`).
 * @param {string} root
 * @param {ForbidRule} rule
 * @param {Record<string, string>} workspace
 * @returns {{ skipped: boolean; hits: { pkg: string; from: string }[] }}
 */
export function checkRule(root, rule, workspace) {
  const entry = join(root, rule.entry);
  if (!existsSync(entry)) return { skipped: true, hits: [] };
  const entries = entry.endsWith('.html') ? htmlEntries(entry) : [entry];
  const { externals } = walkStatic(root, entries, workspace);
  const hits = rule.packages
    .filter((p) => externals.has(p))
    .map((p) => ({ pkg: p, from: externals.get(p) ?? '' }));
  return { skipped: false, hits };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--root');
  const root =
    i > 0 ? resolve(process.argv[i + 1] ?? '.') : fileURLToPath(new URL('..', import.meta.url));
  const { workspacePackages } = await import('./eslint/configs.js');
  const budget = /** @type {{ forbidStatic?: ForbidRule[] }} */ (
    parseJson(readFileSync(fileURLToPath(new URL('bundle-budget.json', import.meta.url)), 'utf8'))
  );
  let bad = 0;
  for (const rule of budget.forbidStatic ?? []) {
    const r = checkRule(root, rule, workspacePackages(root));
    if (r.skipped) {
      console.log(`import-graph: bỏ qua ${rule.name} (chưa có ${rule.entry})`);
      continue;
    }
    for (const h of r.hits) console.error(`import-graph: ${rule.name} kéo ${h.pkg} (từ ${h.from})`);
    if (r.hits.length === 0) console.log(`import-graph ok  ${rule.name}`);
    bad += r.hits.length;
  }
  process.exit(bad === 0 ? 0 : 1);
}
