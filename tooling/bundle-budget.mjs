// SPDX-License-Identifier: Apache-2.0
// Ngân sách tải của Studio theo tooling/bundle-budget.json.
// - initial: mọi tài sản trong dist trừ các nhóm worker tải lười; đo gzip.
// - workers: mỗi nhóm (khớp regex theo đường dẫn file) có trần riêng; .wasm và .glb đo brotli.
// Dùng: node tooling/bundle-budget.mjs [thư mục dist] [--baseline file.json] [--write-baseline file.json]
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

/**
 * Đọc JSON thành `unknown` để nơi gọi tự khai kiểu.
 * @param {string} text
 * @returns {unknown}
 */
const parseJson = (text) => JSON.parse(text);

const ASSET = /\.(js|mjs|css|html|wasm|json|svg|woff2?|glb)$/;

/**
 * @typedef {{ file: string; raw: number; gzip: number; brotli: number }} Asset
 * @typedef {{ name: string; match: string; maxGzipBytes?: number; maxBrotliBytes?: number; maxFiles?: number }} WorkerBudget
 * @typedef {{ initial: { maxGzipBytes: number }; workers: WorkerBudget[] }} Budget
 * @typedef {{ name: string; files: Asset[]; gzip: number; brotli: number; limit: number; metric: 'gzip' | 'brotli'; over: boolean }} Group
 */

/**
 * Đo kích thước thô, gzip (mức 9) và brotli (mức 11) của từng tài sản.
 * @param {string} dir
 * @returns {Asset[]}
 */
export function measure(dir) {
  /** @type {Asset[]} */
  const out = [];
  /** @param {string} d */
  const walk = (d) => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else if (ASSET.test(e)) {
        const buf = readFileSync(p);
        out.push({
          file: relative(dir, p).split(sep).join('/'),
          raw: buf.length,
          gzip: gzipSync(buf, { level: 9 }).length,
          brotli: brotliCompressSync(buf, {
            params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
          }).length,
        });
      }
    }
  };
  walk(dir);
  return out.sort((a, b) => b.gzip - a.gzip);
}

/**
 * Chia tài sản vào nhóm worker (khớp đầu tiên) hoặc nhóm ban đầu, rồi so với trần.
 * @param {Asset[]} assets
 * @param {Budget} budget
 * @returns {Group[]}
 */
export function evaluate(assets, budget) {
  const rules = budget.workers.map((w) => ({ w, re: new RegExp(w.match) }));
  /** @type {Map<string, Asset[]>} */
  const byGroup = new Map([['initial', []]]);
  for (const w of budget.workers) byGroup.set(w.name, []);
  for (const a of assets) {
    const hit = rules.find((r) => r.re.test(a.file));
    byGroup.get(hit ? hit.w.name : 'initial')?.push(a);
  }
  /** @type {Group[]} */
  const groups = [];
  for (const [name, files] of byGroup) {
    const gzip = files.reduce((s, f) => s + f.gzip, 0);
    const brotli = files.reduce((s, f) => s + f.brotli, 0);
    const w = budget.workers.find((x) => x.name === name);
    /** @type {'gzip' | 'brotli'} */
    const metric = w?.maxBrotliBytes !== undefined ? 'brotli' : 'gzip';
    const limit =
      name === 'initial'
        ? budget.initial.maxGzipBytes
        : (w?.maxBrotliBytes ?? w?.maxGzipBytes ?? Number.POSITIVE_INFINITY);
    const size = metric === 'brotli' ? brotli : gzip;
    const tooMany = w?.maxFiles !== undefined && files.length > w.maxFiles;
    groups.push({ name, files, gzip, brotli, limit, metric, over: size > limit || tooMany });
  }
  return groups;
}

/**
 * File của nhóm tải lười mà index.html tham chiếu (script, modulepreload, preload): phải rỗng.
 * @param {string} html nội dung dist/index.html
 * @param {Budget} budget
 * @returns {{ group: string; ref: string }[]}
 */
export function lazyRefsInHtml(html, budget) {
  const rules = budget.workers.map((w) => ({ name: w.name, re: new RegExp(w.match) }));
  /** @type {{ group: string; ref: string }[]} */
  const out = [];
  for (const m of html.matchAll(/\b(?:src|href)="([^"]+)"/g)) {
    const ref = m[1] ?? '';
    const hit = rules.find((r) => r.re.test(ref));
    if (hit) out.push({ group: hit.name, ref });
  }
  return out;
}

function main() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const args = process.argv.slice(2);
  const opt = (/** @type {string} */ f) => {
    const i = args.indexOf(f);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const dist = args[0] && !args[0].startsWith('--') ? args[0] : join(root, 'apps/studio/dist');
  if (!existsSync(dist)) {
    console.log(`bundle-budget: bỏ qua, chưa có ${relative(root, dist)} (chưa build Studio)`);
    return;
  }
  const budget = /** @type {Budget} */ (
    parseJson(readFileSync(join(root, 'tooling/bundle-budget.json'), 'utf8'))
  );
  const groups = evaluate(measure(dist), budget);
  const indexHtml = join(dist, 'index.html');
  const lazyRefs = existsSync(indexHtml)
    ? lazyRefsInHtml(readFileSync(indexHtml, 'utf8'), budget)
    : [];
  for (const r of lazyRefs)
    console.error(`bundle-budget: index.html tham chiếu ${r.ref} của nhóm tải lười ${r.group}`);
  const kb = (/** @type {number} */ n) => `${(n / 1024).toFixed(1)} KB`;
  for (const g of groups) {
    if (g.files.length === 0) continue;
    const size = g.metric === 'brotli' ? g.brotli : g.gzip;
    console.log(
      `${g.over ? 'VƯỢT' : 'ok  '} ${g.name.padEnd(16)} ${kb(size).padStart(10)} ${g.metric} / ${kb(g.limit)} (gzip ${kb(g.gzip)}, brotli ${kb(g.brotli)}, ${g.files.length} file)`,
    );
  }
  const initial = groups.find((g) => g.name === 'initial');
  const baselineFile = opt('--baseline');
  if (initial && baselineFile && existsSync(baselineFile)) {
    const base = /** @type {{ total: number }} */ (parseJson(readFileSync(baselineFile, 'utf8')));
    const diff = initial.gzip - base.total;
    console.log(`bundle-budget: ban đầu chênh so với mốc ${diff >= 0 ? '+' : ''}${kb(diff)}`);
  }
  const write = opt('--write-baseline');
  if (write && initial)
    writeFileSync(write, `${JSON.stringify({ total: initial.gzip }, null, 2)}\n`);
  if (groups.some((g) => g.over) || lazyRefs.length > 0) {
    console.error('bundle-budget: có nhóm vượt ngân sách hoặc tài sản tải lười bị nạp sẵn');
    process.exit(1);
  }
  console.log('bundle-budget ok');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
