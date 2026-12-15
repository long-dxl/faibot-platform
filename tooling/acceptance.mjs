// SPDX-License-Identifier: Apache-2.0
// Báo cáo nghiệm thu Platform: đọc tooling/acceptance-criteria.json (cùng nội dung với docs/ACCEPTANCE.md), đối chiếu
// với kết quả test có sẵn và in bảng ĐẠT / KHÔNG ĐẠT / CHƯA ĐO.
//
//   pnpm acceptance                      chế độ nhẹ: đọc mọi log trong .acceptance/ (không chạy gì)
//   pnpm acceptance --logs a.json b.xml  đọc đúng các file đó
//   pnpm acceptance --run                chạy phần rẻ (unit, secrets, audit) ghi vào .acceptance/ rồi báo cáo
//   pnpm acceptance --json               in kết quả dạng JSON
//   pnpm acceptance --tier 1|1b|all      chọn bảng: Tầng 1 (PC/PD/Q), Tầng 1b (EC.*, docs/EDGE-CASES.md), hoặc cả hai (mặc định)
//   pnpm acceptance --strict             cổng trước deploy: thoát mã 1 nếu còn dòng chưa ĐẠT (kể cả PHỦ MỘT PHẦN, CHƯA ĐO, CHƯA CÓ TEST)
//
// Luật xếp loại một dòng: có test hỏng thì KHÔNG ĐẠT; mọi test đạt mà dòng còn `partial` hoặc còn test `planned` chưa có
// kết quả thì PHỦ MỘT PHẦN (không bao giờ ĐẠT); chỉ có test `planned` chưa viết thì CHƯA CÓ TEST; thiếu log thì CHƯA ĐO.
// Test loại `metric` đọc số đo từ `.acceptance/ec-*.json` ({ id, value, unit, limit, pass, dir? }) và so với ngưỡng.
//
// Định dạng log nhận diện theo nội dung: vitest `--reporter=json`, Playwright `--reporter=json`, pytest `--junitxml`.
// Exit code: 0 khi không dòng nào KHÔNG ĐẠT, 1 nếu có (CHƯA ĐO không làm đỏ ở chế độ thường; --strict thì làm đỏ), 2 khi lỗi dùng.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(import.meta.dirname, '..');
const DEFAULT_DIR = join(root, '.acceptance');

export const PASS = 'ĐẠT';
export const FAIL = 'KHÔNG ĐẠT';
export const NOT_MEASURED = 'CHƯA ĐO';
export const PARTIAL = 'PHỦ MỘT PHẦN';
export const NO_TEST = 'CHƯA CÓ TEST';
export const STATUSES = [PASS, PARTIAL, FAIL, NOT_MEASURED, NO_TEST];

/** @typedef {{ kind: 'vitest'|'playwright'|'pytest', file: string, title: string, status: 'passed'|'failed'|'skipped' }} Rec */
/** @typedef {{ kind: string, file?: string, match?: string, name?: string, code: string, planned?: boolean, min?: number }} TestSpec */
/** @typedef {{ id: string, tier?: string, group?: string, title: string, threshold: string, tests: TestSpec[], partial?: string, fixed?: { status: string, note: string }, todo?: string, note?: string, command?: string }} Criterion */
/** @typedef {{ id: string, tier?: string, title: string, threshold: string, status: string, detail: string }} Row */
/** @typedef {{ id: string, value: number, unit?: string, limit: number, pass?: boolean, dir?: string }} Metric */
/** @typedef {{ testResults?: { name: string, assertionResults?: { fullName?: string, title?: string, status: string }[] }[] }} VitestJson */
/** @typedef {{ title?: string, file?: string, specs?: { title: string, file?: string, tests?: { status?: string, results?: { status?: string }[] }[] }[], suites?: PwSuite[] }} PwSuite */

/**
 * Kết quả vitest `--reporter=json`.
 * @param {string} text
 * @returns {Rec[]}
 */
export function parseVitestJson(text) {
  const j = /** @type {VitestJson} */ (parseJson(text));
  /** @type {Rec[]} */
  const out = [];
  for (const f of j.testResults ?? []) {
    for (const a of f.assertionResults ?? []) {
      const s = a.status === 'passed' ? 'passed' : a.status === 'failed' ? 'failed' : 'skipped';
      out.push({ kind: 'vitest', file: f.name, title: a.fullName ?? a.title ?? '', status: s });
    }
  }
  return out;
}

/**
 * Kết quả Playwright `--reporter=json` (suite lồng nhau; test nhiều lần chạy tính theo kết quả cuối).
 * @param {string} text
 * @returns {Rec[]}
 */
export function parsePlaywrightJson(text) {
  const j = /** @type {PwSuite} */ (parseJson(text));
  /** @type {Rec[]} */
  const out = [];
  /** @param {PwSuite} suite @param {string[]} titles */
  const walk = (suite, titles) => {
    const t = suite.title && suite.title !== suite.file ? [...titles, suite.title] : titles;
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        const last = test.results?.at(-1)?.status;
        const st = test.status ?? last;
        const status =
          st === 'expected' || st === 'flaky'
            ? 'passed'
            : st === 'skipped' || last === 'skipped'
              ? 'skipped'
              : 'failed';
        out.push({
          kind: 'playwright',
          file: spec.file ?? suite.file ?? '',
          title: [...t, spec.title].join(' '),
          status,
        });
      }
    }
    for (const s of suite.suites ?? []) walk(s, t);
  };
  for (const s of j.suites ?? []) walk(s, []);
  return out;
}

/**
 * @param {string} text
 * @returns {unknown}
 */
function parseJson(text) {
  return JSON.parse(text);
}

/** @param {string} s */
const unescapeXml = (s) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

/**
 * Kết quả pytest `--junitxml`. `file` là classname đổi dấu chấm thành gạch chéo.
 * @param {string} text
 * @returns {Rec[]}
 */
export function parseJunitXml(text) {
  /** @type {Rec[]} */
  const out = [];
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (let m; (m = re.exec(text)) !== null;) {
    /** @param {string} n */
    const attr = (n) => {
      const r = new RegExp(`\\b${n}="([^"]*)"`).exec(m[1] ?? '');
      return unescapeXml(r?.[1] ?? '');
    };
    const body = m[3] ?? '';
    const status = /<(failure|error)\b/.test(body)
      ? 'failed'
      : /<skipped\b/.test(body)
        ? 'skipped'
        : 'passed';
    out.push({
      kind: 'pytest',
      file: `${attr('classname').replace(/\./g, '/')}.py`,
      title: attr('name'),
      status,
    });
  }
  return out;
}

/**
 * Nhận diện định dạng theo nội dung. Trả `null` nếu không phải log test.
 * @param {string} text
 * @returns {Rec[] | null}
 */
export function parseAny(text) {
  const t = text.trimStart();
  if (t.startsWith('<')) return parseJunitXml(text);
  if (t.startsWith('{')) {
    const j = /** @type {Record<string, unknown>} */ (parseJson(text));
    if (Array.isArray(j['testResults'])) return parseVitestJson(text);
    if (Array.isArray(j['suites'])) return parsePlaywrightJson(text);
  }
  return null;
}

/** @param {string} f */
const stem = (f) => basename(f).replace(/\.(py|ts|tsx|mjs)$/, '');

/**
 * Spec trùng bản ghi: cùng loại, tên file (không phần mở rộng) khớp, tiêu đề chứa `match`.
 * @param {TestSpec} spec
 * @param {Rec} r
 */
function specMatches(spec, r) {
  if (spec.kind !== r.kind) return false;
  const rf = r.kind === 'pytest' ? basename(r.file) : r.file;
  return stem(rf) === stem(spec.file ?? '') && r.title.includes(spec.match ?? '');
}

/**
 * Đọc số đo `{ id, value, unit, limit, pass, dir? }` (một đối tượng hoặc mảng). `dir` là `max` (mặc định: value ≤ limit)
 * hoặc `min` (value ≥ limit). Trả `null` nếu không phải dạng số đo.
 * @param {unknown} j
 * @returns {Metric[] | null}
 */
export function parseMetrics(j) {
  /** @type {unknown[]} */
  const list = Array.isArray(j) ? /** @type {unknown[]} */ (j) : [j];
  /** @type {Metric[]} */
  const out = [];
  for (const m of list) {
    if (m === null || typeof m !== 'object') return null;
    const o = /** @type {Record<string, unknown>} */ (m);
    if (typeof o['id'] !== 'string' || !('value' in o) || !('limit' in o)) return null;
    out.push(/** @type {Metric} */ (o));
  }
  return out.length > 0 ? out : null;
}

/**
 * Đánh giá một số đo: ĐẠT chỉ khi số trong ngưỡng VÀ `pass` không phải false; log tự mâu thuẫn (pass=true mà số vượt
 * ngưỡng) tính KHÔNG ĐẠT, không tin cờ `pass`.
 * @param {Metric} m
 * @returns {{ ok: boolean, note: string }}
 */
function checkMetric(m) {
  const min = m.dir === 'min';
  const finite = Number.isFinite(m.value) && Number.isFinite(m.limit);
  const inRange = finite && (min ? m.value >= m.limit : m.value <= m.limit);
  const ok = inRange && m.pass !== false;
  const unit = m.unit ? ` ${m.unit}` : '';
  const conflict =
    m.pass === true && !inRange ? ' (log tự mâu thuẫn: ghi pass nhưng số vượt ngưỡng)' : '';
  return {
    ok,
    note: `${m.value}${unit}, ngưỡng ${min ? '≥' : '≤'} ${m.limit}${unit}${conflict}`,
  };
}

/**
 * Đánh giá một chỉ tiêu.
 * @param {Criterion} c chỉ tiêu trong acceptance-criteria.json
 * @param {Rec[]} recs mọi bản ghi test đã đọc
 * @param {Map<string, number>} exits mã thoát của lệnh (secrets, audit)
 * @param {Map<string, Metric>} metrics số đo từ .acceptance/ec-*.json
 * @returns {{ status: string, detail: string }}
 */
export function evaluate(c, recs, exits = new Map(), metrics = new Map()) {
  if (c.fixed?.status === 'KHONG_DAT') return { status: FAIL, detail: c.fixed.note };
  if (c.fixed?.status === 'CHUA_CO_TEST') return { status: NO_TEST, detail: 'CHƯA CÓ TEST' };
  if (c.tests.length === 0) return { status: NOT_MEASURED, detail: 'không có test gắn' };

  /** @type {string[]} */
  const verdicts = [];
  /** @type {string[]} */
  const notes = [];
  /** @type {string[]} test `planned` chưa có kết quả nào */
  const missing = [];
  for (const spec of c.tests) {
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    if (spec.kind === 'exit') {
      const code = exits.get(spec.name ?? '');
      if (code === undefined) {
        verdicts.push(NOT_MEASURED);
        notes.push(`${spec.code}: chưa có .acceptance/${spec.name}.exit`);
        continue;
      }
      verdicts.push(code === 0 ? PASS : FAIL);
      notes.push(`${spec.code}: exit ${code}`);
      continue;
    }
    if (spec.kind === 'metric') {
      const m = metrics.get(spec.name ?? '');
      if (m === undefined) {
        if (spec.planned) missing.push(spec.code);
        else {
          verdicts.push(NOT_MEASURED);
          notes.push(`${spec.code}: chưa có số đo ${spec.name}`);
        }
        continue;
      }
      const r = checkMetric(m);
      verdicts.push(r.ok ? PASS : FAIL);
      notes.push(`${spec.code}: ${r.note}`);
      continue;
    }
    const pool =
      spec.kind === 'vitest-all'
        ? recs.filter((r) => r.kind === 'vitest')
        : spec.kind === 'playwright-all'
          ? recs.filter((r) => r.kind === 'playwright')
          : recs.filter((r) => specMatches(spec, r));
    for (const r of pool) {
      if (r.status === 'passed') passed++;
      else if (r.status === 'failed') failed++;
      else skipped++;
    }
    // Dòng "toàn bộ" (vitest-all, playwright-all) chỉ ĐẠT khi log đủ lớn (`min` test đạt); test bỏ qua không tính là xanh.
    const isAll = spec.kind.endsWith('-all');
    const need = isAll ? Math.max(1, spec.min ?? 1) : 1;
    if (failed > 0) verdicts.push(FAIL);
    else if (passed >= need) verdicts.push(PASS);
    else if (isAll && passed > 0) {
      verdicts.push(NOT_MEASURED);
      notes.push(`${spec.code}: log chỉ có ${passed} test đạt, cần ≥ ${need} (log toàn bộ)`);
      continue;
    } else if (spec.planned) {
      missing.push(spec.code);
      continue;
    } else verdicts.push(NOT_MEASURED);
    notes.push(`${spec.code}: ${passed} đạt, ${failed} hỏng, ${skipped} bỏ qua`);
  }
  if (missing.length > 0) notes.push(`thiếu: ${missing.join(', ')}`);
  if (c.partial) notes.push(`chưa phủ đủ ngưỡng: ${c.partial}`);
  const detail = notes.join('; ');

  if (verdicts.includes(FAIL)) return { status: FAIL, detail };
  if (verdicts.length === 0) return { status: NO_TEST, detail };
  if (!verdicts.every((v) => v === PASS)) return { status: NOT_MEASURED, detail };
  // Mọi test đã có đều đạt. Chưa đủ phủ (còn test chưa viết hoặc khai `partial`) thì không được ĐẠT.
  return { status: missing.length > 0 || c.partial ? PARTIAL : PASS, detail };
}

/**
 * Đọc mọi log trong danh sách file; file không nhận diện được thì bỏ qua. Trả bản ghi, mã thoát và số đo.
 * @param {string[]} files
 * @returns {{ recs: Rec[], exits: Map<string, number>, metrics: Map<string, Metric> }}
 */
export function loadLogs(files) {
  /** @type {Rec[]} */
  const recs = [];
  /** @type {Map<string, number>} */
  const exits = new Map();
  /** @type {Map<string, Metric>} */
  const metrics = new Map();
  for (const f of files) {
    if (f.endsWith('.exit')) {
      const n = Number(readFileSync(f, 'utf8').trim());
      if (Number.isInteger(n)) exits.set(basename(f, '.exit'), n);
      continue;
    }
    if (!/\.(json|xml)$/.test(f)) continue;
    try {
      const text = readFileSync(f, 'utf8');
      if (f.endsWith('.json') && /^\s*[[{]/.test(text)) {
        const ms = parseMetrics(parseJson(text));
        if (ms !== null) {
          for (const m of ms) metrics.set(m.id, m);
          continue;
        }
      }
      const r = parseAny(text);
      if (r !== null) recs.push(...r);
    } catch {
      // file hỏng: coi như không có
    }
  }
  return { recs, exits, metrics };
}

/** @returns {Criterion[]} */
export function loadCriteria(path = join(import.meta.dirname, 'acceptance-criteria.json')) {
  return /** @type {{ criteria: Criterion[] }} */ (parseJson(readFileSync(path, 'utf8'))).criteria;
}

/**
 * @param {Criterion[]} criteria
 * @param {Rec[]} recs
 * @param {Map<string, number>} [exits]
 * @param {Map<string, Metric>} [metrics]
 * @returns {Row[]}
 */
export function report(criteria, recs, exits = new Map(), metrics = new Map()) {
  return criteria.map((c) => ({
    id: c.id,
    tier: c.tier ?? '1',
    title: c.title,
    threshold: c.threshold,
    ...evaluate(c, recs, exits, metrics),
  }));
}

/**
 * Lọc theo tầng: `1`, `1b` hoặc `all`.
 * @param {Row[]} rows
 * @param {string} tier
 */
export function selectTier(rows, tier) {
  return tier === 'all' ? rows : rows.filter((r) => (r.tier ?? '1') === tier);
}

/**
 * Dòng tổng kết số dòng theo từng trạng thái.
 * @param {Row[]} rows
 * @param {string} label
 */
export function summarize(rows, label) {
  const n = (/** @type {string} */ st) => rows.filter((r) => r.status === st).length;
  return `${label}: ${STATUSES.map((st) => `${n(st)} ${st}`).join(', ')} trên ${rows.length}`;
}

/**
 * Mã thoát. Thường: 1 khi có dòng KHÔNG ĐẠT. `strict`: 1 khi còn dòng nào chưa ĐẠT.
 * @param {Row[]} rows
 * @param {boolean} strict
 */
export function exitCode(rows, strict) {
  return rows.some((r) => (strict ? r.status !== PASS : r.status === FAIL)) ? 1 : 0;
}

/**
 * @param {string[]} argv
 * @returns {{ json: boolean, strict: boolean, tier: string, error?: string }}
 */
export function parseArgs(argv) {
  const json = argv.includes('--json');
  const strict = argv.includes('--strict');
  const i = argv.indexOf('--tier');
  const tier = i >= 0 ? (argv[i + 1] ?? '') : 'all';
  if (!['1', '1b', 'all'].includes(tier)) {
    return { json, strict, tier, error: `--tier nhận 1, 1b hoặc all (nhận: '${tier}')` };
  }
  return { json, strict, tier };
}

/** @param {Row[]} rows */
export function formatTable(rows) {
  /** @param {'id'|'title'|'threshold'|'status'} k */
  const w = (k) => Math.max(...rows.map((r) => [...String(r[k])].length), k.length);
  /** @param {string} s @param {number} n */
  const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - [...String(s)].length));
  const wid = w('id');
  const wti = w('title');
  const wst = Math.max(...rows.map((r) => [...r.status].length));
  return rows
    .map((r) => `${pad(r.id, wid)}  ${pad(r.status, wst)}  ${pad(r.title, wti)}  ${r.threshold}`)
    .join('\n');
}

/** @param {string} dir */
function runCheap(dir) {
  mkdirSync(dir, { recursive: true });
  /** @param {string} cmd @param {string[]} args */
  const sh = (cmd, args) => spawnSync(cmd, args, { cwd: root, stdio: 'inherit' }).status ?? 1;
  sh('pnpm', [
    'exec',
    'vitest',
    'run',
    '--reporter=json',
    `--outputFile=${join(dir, 'vitest.json')}`,
  ]);
  for (const [name, cmd] of [
    ['secrets', 'pnpm secrets'],
    ['audit', 'pnpm audit'],
  ]) {
    const code = sh('sh', ['-c', cmd ?? '']);
    spawnSync('sh', ['-c', `printf '%s\\n' ${code} > '${join(dir, `${name}.exit`)}'`]);
  }
}

/** @param {string[]} argv */
function main(argv) {
  const args = parseArgs(argv);
  if (args.error) {
    console.error(args.error);
    return 2;
  }
  /** @type {string[]} */
  let files;
  const i = argv.indexOf('--logs');
  if (i >= 0) files = argv.slice(i + 1).filter((a) => !a.startsWith('--'));
  else {
    if (argv.includes('--run')) runCheap(DEFAULT_DIR);
    files = existsSync(DEFAULT_DIR)
      ? readdirSync(DEFAULT_DIR).map((f) => join(DEFAULT_DIR, f))
      : [];
  }
  const missing = files.filter((f) => !existsSync(f));
  if (missing.length > 0) {
    console.error(`không thấy file: ${missing.join(', ')}`);
    return 2;
  }
  const { recs, exits, metrics } = loadLogs(files);
  const all = report(loadCriteria(), recs, exits, metrics);
  const rows = selectTier(all, args.tier);
  if (args.json) console.log(JSON.stringify(rows, null, 2));
  else {
    const tiers = args.tier === 'all' ? ['1', '1b'] : [args.tier];
    for (const t of tiers) {
      const part = selectTier(all, t);
      console.log(`Tầng ${t}`);
      console.log(formatTable(part));
      console.log(`${summarize(part, `Tầng ${t}`)}\n`);
    }
    console.log(`(đọc ${files.length} file log${args.strict ? '; --strict' : ''})`);
  }
  return exitCode(rows, args.strict);
}

/**
 * Script có đang được chạy trực tiếp không. Node phân giải symlink cho `import.meta.url`
 * nhưng giữ nguyên `process.argv[1]` (trên macOS `/var` trỏ tới `/private/var`), nên so sau realpath.
 * @param {string | undefined} argv1
 */
export function isEntry(argv1) {
  if (argv1 === undefined) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    return realpathSync(argv1) === realpathSync(self);
  } catch {
    return false;
  }
}

if (isEntry(process.argv[1])) process.exit(main(process.argv.slice(2)));
