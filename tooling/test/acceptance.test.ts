// SPDX-License-Identifier: Apache-2.0
// Báo cáo nghiệm thu (tooling/acceptance.mjs): đọc log vitest, Playwright, pytest, đánh giá chỉ tiêu, và bảng chỉ tiêu
// khớp docs/ACCEPTANCE.md cùng test có thật trong cây mã.
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  evaluate,
  exitCode,
  formatTable,
  loadCriteria,
  loadLogs,
  parseAny,
  parseArgs,
  parseJunitXml,
  parseMetrics,
  parsePlaywrightJson,
  parseVitestJson,
  report,
  selectTier,
  summarize,
} from '../acceptance.mjs';

const repoRoot = join(import.meta.dirname, '..', '..');

const vitestLog = JSON.stringify({
  testResults: [
    {
      name: '/r/packages/runtime/test/m1lite-runtime.test.ts',
      assertionResults: [
        { fullName: 'ML.8 teleop ML.8.one_leader.left: 60 s', status: 'passed' },
        { fullName: 'ML.8 teleop ML.8.one_leader.right: 60 s', status: 'failed' },
        { fullName: 'ML.8.sim', status: 'pending' },
      ],
    },
  ],
});

const pwLog = JSON.stringify({
  suites: [
    {
      title: 'teleop.spec.ts',
      file: 'teleop.spec.ts',
      specs: [
        {
          title: 'teleop 30 Hz',
          file: 'teleop.spec.ts',
          tests: [{ status: 'expected', results: [{ status: 'passed' }] }],
        },
      ],
      suites: [
        {
          title: 'nhóm',
          specs: [
            {
              title: 'lỗi',
              file: 'teleop.spec.ts',
              tests: [
                { status: 'unexpected', results: [{ status: 'failed' }, { status: 'failed' }] },
              ],
            },
            {
              title: 'chập chờn',
              file: 'teleop.spec.ts',
              tests: [{ status: 'flaky', results: [{ status: 'failed' }, { status: 'passed' }] }],
            },
            {
              title: 'bỏ',
              file: 'teleop.spec.ts',
              tests: [{ status: 'skipped', results: [{ status: 'skipped' }] }],
            },
          ],
        },
      ],
    },
  ],
});

const junit = `<?xml version="1.0"?><testsuites><testsuite>
<testcase classname="tests.test_calibration" name="test_t1_4_ts_calibration_matches_lerobot" time="1"/>
<testcase classname="bus.tests.test_m1lite_calib" name="test_calibration_file[single]"><failure message="x &amp; y">tb</failure></testcase>
<testcase classname="tests.test_x" name="test_skip"><skipped message="s"/></testcase>
</testsuite></testsuites>`;

describe('acceptance.parse', () => {
  it('vitest JSON: trạng thái đạt, hỏng, bỏ qua', () => {
    expect(parseVitestJson(vitestLog).map((r) => r.status)).toEqual([
      'passed',
      'failed',
      'skipped',
    ]);
    expect(parseAny(vitestLog)).toHaveLength(3);
  });

  it('Playwright JSON: suite lồng, retry hỏng hết là hỏng, flaky tính đạt, bỏ qua', () => {
    const r = parsePlaywrightJson(pwLog);
    expect(r.map((x) => x.status)).toEqual(['passed', 'failed', 'passed', 'skipped']);
    expect(r[1]!.title).toBe('nhóm lỗi');
    expect(parseAny(pwLog)).toHaveLength(4);
  });

  it('pytest junit: hỏng, bỏ qua, classname thành đường dẫn', () => {
    const r = parseJunitXml(junit);
    expect(r.map((x) => x.status)).toEqual(['passed', 'failed', 'skipped']);
    expect(r[1]!.file).toBe('bus/tests/test_m1lite_calib.py');
    expect(parseAny(junit)).toHaveLength(3);
  });

  it('nội dung lạ thì trả null', () => {
    expect(parseAny('{"a":1}')).toBeNull();
    expect(parseAny('hello')).toBeNull();
  });
});

describe('acceptance.evaluate', () => {
  const spec = {
    kind: 'vitest',
    file: 'packages/runtime/test/m1lite-runtime.test.ts',
    match: 'ML.8.one_leader',
    code: 'x',
  };
  const c = (over: object) => ({ id: 'T', title: 't', threshold: 'th', tests: [spec], ...over });

  it('một test hỏng thì KHÔNG ĐẠT, tất cả đạt thì ĐẠT, không thấy thì CHƯA ĐO', () => {
    const recs = parseVitestJson(vitestLog);
    expect(evaluate(c({}), recs).status).toBe('KHÔNG ĐẠT');
    expect(
      evaluate(
        c({}),
        recs.filter((r) => r.status === 'passed'),
      ).status,
    ).toBe('ĐẠT');
    expect(evaluate(c({}), []).status).toBe('CHƯA ĐO');
    expect(
      evaluate(
        c({}),
        recs.filter((r) => r.status === 'skipped'),
      ).status,
    ).toBe('CHƯA ĐO');
  });

  it('nhiều test: thiếu một test thì CHƯA ĐO, không ĐẠT', () => {
    const two = c({ tests: [spec, { ...spec, match: 'khong-co', code: 'y' }] });
    expect(evaluate(two, parseVitestJson(vitestLog).slice(0, 1)).status).toBe('CHƯA ĐO');
  });

  it('trạng thái cố định thắng log: KHONG_DAT luôn KHÔNG ĐẠT, CHUA_CO_TEST luôn CHƯA ĐO', () => {
    const passing = parseVitestJson(vitestLog).filter((r) => r.status === 'passed');
    expect(evaluate(c({ fixed: { status: 'KHONG_DAT', note: 'n' } }), passing).status).toBe(
      'KHÔNG ĐẠT',
    );
    expect(
      evaluate(c({ fixed: { status: 'CHUA_CO_TEST', note: 'n' }, tests: [] }), passing).status,
    ).toBe('CHƯA CÓ TEST');
  });

  it('kind exit đọc mã thoát; vitest-all và playwright-all gộp mọi test', () => {
    const ex = { kind: 'exit', name: 'secrets', code: 's' };
    expect(evaluate(c({ tests: [ex] }), [], new Map([['secrets', 0]])).status).toBe('ĐẠT');
    expect(evaluate(c({ tests: [ex] }), [], new Map([['secrets', 1]])).status).toBe('KHÔNG ĐẠT');
    expect(evaluate(c({ tests: [ex] }), []).status).toBe('CHƯA ĐO');
    const all = c({ tests: [{ kind: 'vitest-all', code: 'u' }] });
    expect(evaluate(all, parseVitestJson(vitestLog)).status).toBe('KHÔNG ĐẠT');
    expect(
      evaluate(c({ tests: [{ kind: 'playwright-all', code: 'e' }] }), parsePlaywrightJson(pwLog))
        .status,
    ).toBe('KHÔNG ĐẠT');
  });

  it('pytest khớp theo tên file và tiêu đề tham số hoá', () => {
    const p = {
      kind: 'pytest',
      file: 'tools/compat/bus/tests/test_m1lite_calib.py',
      match: 'test_calibration_file',
      code: 'p',
    };
    expect(evaluate(c({ tests: [p] }), parseJunitXml(junit)).status).toBe('KHÔNG ĐẠT');
  });

  it('partial: mọi test xanh mà dòng còn thiếu phủ thì PHỦ MỘT PHẦN, không ĐẠT', () => {
    const green = parseVitestJson(vitestLog).filter((r) => r.status === 'passed');
    const r = evaluate(c({ partial: 'thiếu e2e' }), green);
    expect(r.status).toBe('PHỦ MỘT PHẦN');
    expect(r.detail).toContain('thiếu e2e');
    // Không có cờ thì vẫn ĐẠT; test hỏng thì KHÔNG ĐẠT dù partial; thiếu log thì CHƯA ĐO.
    expect(evaluate(c({}), green).status).toBe('ĐẠT');
    expect(evaluate(c({ partial: 'x' }), parseVitestJson(vitestLog)).status).toBe('KHÔNG ĐẠT');
    expect(evaluate(c({ partial: 'x' }), []).status).toBe('CHƯA ĐO');
  });

  it('planned: test chưa viết thì dòng PHỦ MỘT PHẦN và nêu thiếu gì; viết rồi mà hỏng thì KHÔNG ĐẠT', () => {
    const green = parseVitestJson(vitestLog).filter((r) => r.status === 'passed');
    const planned = {
      kind: 'vitest',
      file: 'x/ec.test.ts',
      match: 'EC.X.1:',
      code: 'EC.X.1',
      planned: true,
    };
    const row = c({ tests: [spec, planned] });
    const r = evaluate(row, green);
    expect(r.status).toBe('PHỦ MỘT PHẦN');
    expect(r.detail).toContain('thiếu: EC.X.1');
    // Chỉ có test planned chưa viết: CHƯA CÓ TEST.
    expect(evaluate(c({ tests: [planned] }), green).status).toBe('CHƯA CÓ TEST');
    // Test planned đã chạy và xanh, không còn thiếu: ĐẠT.
    const done = [
      ...green,
      { kind: 'vitest', file: '/r/x/ec.test.ts', title: 'EC.X.1: ok', status: 'passed' },
    ] as typeof green;
    expect(evaluate(row, done).status).toBe('ĐẠT');
    const bad = [...done.slice(0, -1), { ...done.at(-1)!, status: 'failed' }] as typeof green;
    expect(evaluate(row, bad).status).toBe('KHÔNG ĐẠT');
  });

  it('metric: so số đo với ngưỡng, không tin cờ pass khi số vượt ngưỡng', () => {
    const m = { kind: 'metric', name: 'EC.K.1.heap', code: 'heap' };
    const row = c({ tests: [m] });
    const mk = (over: object) =>
      new Map([
        [
          'EC.K.1.heap',
          { id: 'EC.K.1.heap', value: 3.1, unit: '%', limit: 10, pass: true, ...over },
        ],
      ]);
    const ok = evaluate(row, [], new Map(), mk({}));
    expect(ok.status).toBe('ĐẠT');
    expect(ok.detail).toContain('3.1 %, ngưỡng ≤ 10 %');
    expect(evaluate(row, [], new Map(), mk({ value: 12 })).status).toBe('KHÔNG ĐẠT');
    // log nói pass nhưng số vượt ngưỡng: mâu thuẫn, KHÔNG ĐẠT
    const lie = evaluate(row, [], new Map(), mk({ value: 12, pass: true }));
    expect(lie.status).toBe('KHÔNG ĐẠT');
    expect(lie.detail).toContain('mâu thuẫn');
    // số đúng ngưỡng nhưng log ghi pass=false: KHÔNG ĐẠT
    expect(evaluate(row, [], new Map(), mk({ pass: false })).status).toBe('KHÔNG ĐẠT');
    // dir=min: 17/20 với ngưỡng ≥ 18
    expect(evaluate(row, [], new Map(), mk({ value: 17, limit: 18, dir: 'min' })).status).toBe(
      'KHÔNG ĐẠT',
    );
    expect(evaluate(row, [], new Map(), mk({ value: 18, limit: 18, dir: 'min' })).status).toBe(
      'ĐẠT',
    );
    expect(evaluate(row, [], new Map(), mk({ value: Number.NaN })).status).toBe('KHÔNG ĐẠT');
    expect(evaluate(row, [], new Map(), new Map()).status).toBe('CHƯA ĐO');
    // số đo planned chưa có: PHỦ MỘT PHẦN khi test khác đã xanh
    const green = parseVitestJson(vitestLog).filter((r) => r.status === 'passed');
    expect(evaluate(c({ tests: [spec, { ...m, planned: true }] }), green).status).toBe(
      'PHỦ MỘT PHẦN',
    );
  });

  it('parseMetrics và loadLogs đọc ec-*.json (một đối tượng hoặc mảng), bỏ qua log test', () => {
    expect(parseMetrics({ id: 'a', value: 1, limit: 2 })).toHaveLength(1);
    expect(
      parseMetrics([
        { id: 'a', value: 1, limit: 2 },
        { id: 'b', value: 3, limit: 4 },
      ]),
    ).toHaveLength(2);
    expect(parseMetrics({ testResults: [] })).toBeNull();
    expect(parseMetrics([])).toBeNull();
    const dir = mkdtempSync(join(tmpdir(), 'acc-'));
    try {
      writeFileSync(
        join(dir, 'ec-soak.json'),
        JSON.stringify([{ id: 'EC.K.1.heap', value: 3, limit: 10, pass: true }]),
      );
      writeFileSync(join(dir, 'vitest.json'), vitestLog);
      const { recs, metrics } = loadLogs([join(dir, 'ec-soak.json'), join(dir, 'vitest.json')]);
      expect(metrics.get('EC.K.1.heap')?.value).toBe(3);
      expect(recs).toHaveLength(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--tier lọc theo tầng, --strict làm thoát mã 1 khi còn dòng chưa ĐẠT', () => {
    const rows = [
      { id: 'A', tier: '1', title: '', threshold: '', status: 'ĐẠT', detail: '' },
      { id: 'EC.A', tier: '1b', title: '', threshold: '', status: 'PHỦ MỘT PHẦN', detail: '' },
      { id: 'EC.B', tier: '1b', title: '', threshold: '', status: 'CHƯA ĐO', detail: '' },
    ];
    expect(selectTier(rows, '1b').map((r) => r.id)).toEqual(['EC.A', 'EC.B']);
    expect(selectTier(rows, '1').map((r) => r.id)).toEqual(['A']);
    expect(selectTier(rows, 'all')).toHaveLength(3);
    expect(summarize(selectTier(rows, '1b'), 'Tầng 1b')).toBe(
      'Tầng 1b: 0 ĐẠT, 1 PHỦ MỘT PHẦN, 0 KHÔNG ĐẠT, 1 CHƯA ĐO, 0 CHƯA CÓ TEST trên 2',
    );
    expect(exitCode(rows, false)).toBe(0);
    expect(exitCode(rows, true)).toBe(1);
    expect(exitCode(rows.slice(0, 1), true)).toBe(0);
    expect(exitCode([{ ...rows[0]!, status: 'KHÔNG ĐẠT' }], false)).toBe(1);
    expect(parseArgs(['--tier', '1b', '--strict'])).toEqual({
      json: false,
      strict: true,
      tier: '1b',
    });
    expect(parseArgs([]).tier).toBe('all');
    expect(parseArgs(['--tier', '2']).error).toBeTruthy();
    expect(parseArgs(['--tier']).error).toBeTruthy();
  });

  it('vitest-all và playwright-all: log quá nhỏ hoặc toàn test bỏ qua không được ĐẠT', () => {
    const rec = (kind: string, status: string, i: number) => ({
      kind,
      file: `f${i}.ts`,
      title: `t${i}`,
      status,
    });
    const many = (kind: string, n: number, status = 'passed') =>
      Array.from({ length: n }, (_, i) => rec(kind, status, i)) as never;
    const q1 = c({ tests: [{ kind: 'vitest-all', min: 100, code: 'pnpm test' }] });
    // một test xanh trong log vài file không đủ: CHƯA ĐO
    const tiny = evaluate(q1, many('vitest', 1));
    expect(tiny.status).toBe('CHƯA ĐO');
    expect(tiny.detail).toContain('cần ≥ 100');
    expect(evaluate(q1, many('vitest', 99)).status).toBe('CHƯA ĐO');
    expect(evaluate(q1, many('vitest', 100)).status).toBe('ĐẠT');
    // test bỏ qua không tính là xanh
    const skipped = [...many('vitest', 99), ...many('vitest', 50, 'skipped')];
    expect(evaluate(q1, skipped).status).toBe('CHƯA ĐO');
    expect(evaluate(q1, [...many('vitest', 100), ...many('vitest', 1, 'failed')]).status).toBe(
      'KHÔNG ĐẠT',
    );
    const q2 = c({ tests: [{ kind: 'playwright-all', min: 10, code: 'pnpm e2e' }] });
    expect(evaluate(q2, many('playwright', 3)).status).toBe('CHƯA ĐO');
    expect(evaluate(q2, many('playwright', 10)).status).toBe('ĐẠT');
    // log của loại khác không giúp được
    expect(evaluate(q2, many('vitest', 500)).status).toBe('CHƯA ĐO');
  });

  it('chạy script từ đường dẫn có khoảng trắng và dấu: --strict vẫn in bảng và thoát mã 1', () => {
    const base = mkdtempSync(join(tmpdir(), 'acc '));
    try {
      const dir = join(base, 'thư mục #1 (x)', 'tooling');
      mkdirSync(dir, { recursive: true });
      for (const f of ['acceptance.mjs', 'acceptance-criteria.json'])
        copyFileSync(join(repoRoot, 'tooling', f), join(dir, f));
      const r = spawnSync(
        process.execPath,
        [join(dir, 'acceptance.mjs'), '--tier', '1b', '--strict'],
        { encoding: 'utf8' },
      );
      expect(r.stdout).toContain('Tầng 1b');
      expect(r.status).toBe(1);
      const bad = spawnSync(process.execPath, [join(dir, 'acceptance.mjs'), '--tier', 'x'], {
        encoding: 'utf8',
      });
      expect(bad.status).toBe(2);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('chạy script qua đường dẫn symlink (như /var → /private/var trên macOS) vẫn in bảng', () => {
    const base = mkdtempSync(join(tmpdir(), 'acc-link-'));
    try {
      const real = join(base, 'that', 'tooling');
      mkdirSync(real, { recursive: true });
      for (const f of ['acceptance.mjs', 'acceptance-criteria.json'])
        copyFileSync(join(repoRoot, 'tooling', f), join(real, f));
      symlinkSync(join(base, 'that'), join(base, 'lien-ket'), 'dir');
      const r = spawnSync(
        process.execPath,
        [join(base, 'lien-ket', 'tooling', 'acceptance.mjs'), '--tier', '1b'],
        { encoding: 'utf8' },
      );
      expect(r.stdout).toContain('Tầng 1b');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('formatTable căn cột', () => {
    const t = formatTable([
      { id: 'A', title: 'tiêu đề', threshold: 'x', status: 'ĐẠT', detail: '' },
    ]);
    expect(t).toContain('ĐẠT');
    expect(t.split('\n')).toHaveLength(1);
  });
});

describe('acceptance.criteria', () => {
  const criteria = loadCriteria();
  const tier1 = criteria.filter((c: { tier?: string }) => (c.tier ?? '1') === '1');
  const tier1b = criteria.filter((c: { tier?: string }) => c.tier === '1b');
  /** Tiêu đề ec('EC.P.1', ...) có dạng `EC.P.1: ...` còn mã nguồn viết `'EC.P.1'`: bỏ dấu hai chấm cuối khi tìm trong file. */
  const sourceNeedle = (m: string) => m.replace(/:$/, '');

  // Bản công khai không kèm tài liệu nghiệm thu (tooling/public-exclude.txt): bỏ qua đối chiếu với tài liệu.
  const docPath = (f: string) => join(repoRoot, 'docs', f);
  const hasDoc = (f: string) => existsSync(docPath(f));

  it.skipIf(!hasDoc('ACCEPTANCE.md'))(
    'mọi chỉ tiêu Tầng 1 nằm trong docs/ACCEPTANCE.md và ngược lại',
    () => {
      const doc = readFileSync(docPath('ACCEPTANCE.md'), 'utf8');
      const inDoc = [...doc.matchAll(/^\| ((?:PC|PD|Q)\.\d+) \|/gm)].map((m) => m[1]);
      expect(inDoc.sort()).toEqual(tier1.map((c: { id: string }) => c.id).sort());
    },
  );

  it.skipIf(!hasDoc('EDGE-CASES.md'))(
    'mọi mã EC Tầng 1b nằm trong bảng docs/EDGE-CASES.md và ngược lại',
    () => {
      const doc = readFileSync(docPath('EDGE-CASES.md'), 'utf8');
      const inDoc = [...doc.matchAll(/^\| (EC\.[PDSKF]\.\d+) \|/gm)].map((m) => m[1]);
      expect(inDoc.sort()).toEqual(tier1b.map((c: { id: string }) => c.id).sort());
      expect(tier1b).toHaveLength(40);
    },
  );

  it('mỗi test gắn có thật: file tồn tại và chứa mã test (không bịa)', () => {
    for (const c of criteria) {
      for (const t of c.tests) {
        if (t.kind === 'exit' || t.kind === 'metric' || t.kind.endsWith('-all')) continue;
        const p = join(repoRoot, t.file ?? '');
        if (t.planned && !existsSync(p)) continue;
        expect(existsSync(p), `${c.id}: ${t.file}`).toBe(true);
        const has = readFileSync(p, 'utf8').includes(sourceNeedle(t.match ?? ''));
        if (t.planned)
          expect(has, `${c.id}: ${t.match} đã có trong ${t.file}, gỡ cờ planned`).toBe(false);
        else expect(has, `${c.id}: ${t.match} trong ${t.file}`).toBe(true);
      }
    }
  });

  it('match loại EC kết thúc bằng dấu hai chấm (tránh EC.P.1 khớp nhầm EC.P.14)', () => {
    for (const c of criteria) {
      for (const t of c.tests) {
        if (t.match?.startsWith('EC.'))
          expect(t.match, `${c.id}: ${t.code}`).toMatch(/^EC\.[A-Z]\.\d+:$/);
      }
    }
  });

  it('một dòng không khai hai test cùng loại, cùng tên file và cùng match', () => {
    for (const c of criteria) {
      const keys = c.tests
        .filter((t) => t.file)
        .map(
          (t) =>
            `${t.kind}|${(t.file ?? '')
              .split('/')
              .pop()
              ?.replace(/\.(py|ts|tsx|mjs)$/, '')}|${t.match}`,
        );
      expect(new Set(keys).size, `${c.id}: ${keys.join(' ; ')}`).toBe(keys.length);
    }
  });

  it('PC.1 và PC.2 khai partial: log xanh vẫn chỉ PHỦ MỘT PHẦN', () => {
    for (const id of ['PC.1', 'PC.2']) {
      const c = criteria.find((x: { id: string }) => x.id === id)!;
      expect(c.partial, id).toBeTruthy();
      const green = c.tests.map((t) => ({
        kind: t.kind,
        file: t.file ?? '',
        title: t.match ?? '',
        status: 'passed' as const,
      }));
      expect(evaluate(c, green as never).status, id).toBe('PHỦ MỘT PHẦN');
    }
  });

  it('chỉ tiêu không có test thì phải có trạng thái cố định và việc cần làm', () => {
    for (const c of criteria) {
      if (c.tests.length === 0) {
        expect(c.fixed, c.id).toBeDefined();
        expect(c.todo, c.id).toBeTruthy();
      }
    }
  });

  it('dòng khai partial hoặc planned không bao giờ ĐẠT dù mọi log xanh', () => {
    // Mô phỏng log xanh cho mọi test thật gắn với từng dòng Tầng 1b.
    const green = tier1b.flatMap(
      (c: { tests: { kind: string; file?: string; match?: string; planned?: boolean }[] }) =>
        c.tests
          .filter((t) => !t.planned)
          .map((t) => ({
            kind: t.kind,
            file: t.file ?? '',
            title: t.match ?? '',
            status: 'passed' as const,
          })),
    );
    const rows = report(tier1b, green as never, new Map());
    for (const c of tier1b) {
      const r = rows.find((x: { id: string }) => x.id === c.id)!;
      const incomplete =
        Boolean(c.partial) || c.tests.some((t: { planned?: boolean }) => t.planned);
      if (incomplete) expect(r.status, c.id).not.toBe('ĐẠT');
    }
    // Các dòng đã phủ đủ (EC.P.1, EC.D.3) và EC.P.14–P.19 ĐẠT khi log xanh.
    for (const id of ['EC.P.1', 'EC.D.3', 'EC.P.14', 'EC.P.19']) {
      expect(rows.find((x: { id: string }) => x.id === id)!.status, id).toBe('ĐẠT');
    }
    // Có dòng PHỦ MỘT PHẦN thật (không phải tất cả CHƯA ĐO).
    expect(
      rows.filter((x: { status: string }) => x.status === 'PHỦ MỘT PHẦN').length,
    ).toBeGreaterThan(15);
  });

  it('dòng chưa có test nào ở Tầng 1b là CHƯA CÓ TEST, không phải ĐẠT hay CHƯA ĐO', () => {
    const rows = report(tier1b, [], new Map());
    for (const id of ['EC.S.2', 'EC.S.3', 'EC.S.4', 'EC.S.5', 'EC.K.4', 'EC.K.5']) {
      expect(rows.find((x: { id: string }) => x.id === id)!.status, id).toBe('CHƯA CÓ TEST');
    }
  });

  it('hai điểm KHÔNG ĐẠT biết trước: policy sim và 7 chiều mỗi tay, dù log xanh', () => {
    const r = report(criteria, [], new Map());
    expect(r.find((x: { id: string }) => x.id === 'PD.2')!.status).toBe('KHÔNG ĐẠT');
    expect(r.find((x: { id: string }) => x.id === 'PD.3')!.status).toBe('KHÔNG ĐẠT');
    expect(r.find((x: { id: string }) => x.id === 'PD.4')!.status).toBe('CHƯA CÓ TEST');
  });
});
