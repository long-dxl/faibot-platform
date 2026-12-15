// SPDX-License-Identifier: Apache-2.0
// Quy ước của workflow GitHub Actions: action ghim bằng SHA commit, quyền tối thiểu, mọi job có giới hạn
// thời gian, không dùng secret, không có trigger chạy mã của PR với quyền ghi.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const dir = join(import.meta.dirname, '..', '..', '.github', 'workflows');
const files = readdirSync(dir).filter((f) => f.endsWith('.yml'));
const read = (f: string) => readFileSync(join(dir, f), 'utf8');

/** Khối của từng job (thụt 2 dấu cách dưới `jobs:`). */
function jobs(text: string): Map<string, string> {
  const body = text.slice(text.indexOf('\njobs:\n') + 7);
  const out = new Map<string, string>();
  let name = '';
  for (const line of body.split('\n')) {
    const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (m?.[1] !== undefined) {
      name = m[1];
      out.set(name, '');
    } else if (name !== '') out.set(name, `${out.get(name) ?? ''}${line}\n`);
  }
  return out;
}

describe('workflows', () => {
  it('có đủ các workflow phát hành và kiểm', () => {
    expect(files.sort()).toEqual([
      'bridge.yml',
      'browsers.yml',
      'ci.yml',
      'compat.yml',
      'e2e.yml',
      'release.yml',
    ]);
  });

  it.each(files)('%s: action ghim bằng SHA 40 hex kèm chú thích phiên bản', (f) => {
    for (const line of read(f).split('\n')) {
      const m = /^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/.exec(line);
      if (!m?.[1]) continue;
      if (m[1].startsWith('./.github/workflows/')) continue;
      expect(m[1], line).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
      expect(m[2], line).toMatch(/^ # v\d+\.\d+\.\d+$/);
    }
  });

  it.each(files)(
    '%s: quyền mặc định chỉ đọc, không dùng secret, không pull_request_target',
    (f) => {
      const text = read(f);
      expect(text).toMatch(/\npermissions:\n {2}contents: read\n/);
      expect(text).not.toMatch(/secrets\./);
      expect(text).not.toMatch(/secrets: inherit/);
      expect(text).not.toMatch(/pull_request_target|workflow_run/);
      // Biểu thức từ ngữ cảnh người dùng điều khiển không được chèn thẳng vào script.
      expect(text).not.toMatch(/run:.*\$\{\{\s*github\.(head_ref|event\.)/);
    },
  );

  it.each(files)('%s: mọi job có timeout-minutes hoặc là lời gọi workflow trong repo', (f) => {
    for (const [name, block] of jobs(read(f))) {
      const reusable = /^ {4}uses: \.\/\.github\/workflows\/[\w-]+\.yml$/m.test(block);
      expect(reusable || /^ {4}timeout-minutes: \d+$/m.test(block), `${f}:${name}`).toBe(true);
    }
  });

  it('chỉ job publish của release có quyền ghi', () => {
    for (const f of files) {
      const writes = [...read(f).matchAll(/^\s+[\w-]+: write\s*$/gm)].length;
      expect(writes, f).toBe(f === 'release.yml' ? 1 : 0);
    }
    const publish = jobs(read('release.yml')).get('publish') ?? '';
    expect(publish).toMatch(/permissions:\n {6}contents: write\n/);
  });

  it('checkout không giữ token trong .git, trừ khi không có bước nào cần', () => {
    for (const f of files) {
      const text = read(f);
      const checkouts = [...text.matchAll(/uses: actions\/checkout@/g)].length;
      const off = [...text.matchAll(/persist-credentials: false/g)].length;
      expect(off, f).toBe(checkouts);
    }
  });

  it('release chạy đủ cổng trước khi build: ci, e2e, compat, ma trận trình duyệt', () => {
    const j = jobs(read('release.yml'));
    expect(j.get('build')).toMatch(/needs: \[ci, e2e, compat, browsers\]/);
    for (const wf of ['ci', 'e2e', 'compat', 'browsers'])
      expect(read(`${wf}.yml`), wf).toMatch(/\n {2}workflow_call:\n/);
    expect(read('release.yml')).toMatch(/tags: \['v\*\.\*\.\*'\]/);
  });

  it('job build của release không dùng cache pnpm', () => {
    expect(jobs(read('release.yml')).get('build')).not.toMatch(/cache:/);
  });

  it('compat ghim uv kèm checksum; không trộn chỉ mục (không unsafe-best-match, không extra-index-url)', () => {
    const c = read('compat.yml');
    expect(c).toMatch(/version: \d+\.\d+\.\d+\n {10}checksum: [0-9a-f]{64}\n/);
    expect(c).not.toMatch(/unsafe-best-match|unsafe-first-match|extra-index-url/);
    // torch lấy từ chỉ mục PyTorch chỉ với --no-deps và phiên bản ghim.
    expect(c).toMatch(
      /--no-deps \\\n\s+--index-url https:\/\/download\.pytorch\.org\/whl\/cpu \\\n\s+"torch==\$\{TORCH_VERSION\}\+cpu"/,
    );
  });

  it('bridge ghim uv kèm checksum, cài phụ thuộc Python chỉ bằng hash ghim, không trộn chỉ mục', () => {
    const b = read('bridge.yml');
    expect(b).toMatch(/version: \d+\.\d+\.\d+\n {10}checksum: [0-9a-f]{64}\n/);
    expect(b).toMatch(/uv pip install [^\n]*--require-hashes/);
    expect(b).toMatch(/-r services\/policy-bridge\/requirements\.lock/);
    expect(b).toMatch(/-r services\/policy-bridge\/requirements-dev\.lock/);
    expect(b).not.toMatch(/index-url|unsafe-best-match|unsafe-first-match/);
    expect(b).toMatch(/run: sh services\/policy-bridge\/run\.sh/);
  });

  it('ci chạy actionlint kèm shellcheck, cả hai ghim phiên bản và sha256', () => {
    const ci = read('ci.yml');
    expect(ci).toMatch(/ACTIONLINT_VERSION: \d+\.\d+\.\d+\n {2}ACTIONLINT_SHA256: [0-9a-f]{64}\n/);
    expect(ci).toMatch(/SHELLCHECK_VERSION: \d+\.\d+\.\d+\n {2}SHELLCHECK_SHA256: [0-9a-f]{64}\n/);
    expect(ci).toMatch(/sha256sum -c -/);
    expect(ci).toMatch(/actionlint" -shellcheck=/);
  });

  it('e2e chạy Studio bằng Playwright của gói studio, không phải ở gốc repo', () => {
    for (const f of ['e2e.yml', 'browsers.yml']) {
      expect(read(f)).not.toMatch(/run: pnpm exec playwright/);
      expect(read(f)).toMatch(/pnpm --filter @faibotic\/studio exec playwright/);
    }
    expect(read('e2e.yml')).toMatch(/node tooling\/check-dist-csp\.mjs/);
  });
});
