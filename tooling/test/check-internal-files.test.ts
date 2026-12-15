// SPDX-License-Identifier: Apache-2.0
// T0.6: check-internal-files từ chối file nội bộ và dấu vết nội bộ bị git theo dõi.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const script = join(import.meta.dirname, '..', 'check-internal-files.sh');
const repoRoot = join(import.meta.dirname, '..', '..');
const dirs: string[] = [];

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
}

function tempRepo(files: Record<string, string>, force = false): string {
  const dir = mkdtempSync(join(tmpdir(), 'internal-files-'));
  dirs.push(dir);
  git(dir, 'init', '-q');
  writeFileSync(join(dir, '.gitignore'), 'PLAN-*.md\nROADMAP.md\nQC.md\n');
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  git(dir, 'add', ...(force ? ['-f'] : []), '.');
  return dir;
}

function run(dir: string): number | null {
  return spawnSync('sh', [script, dir], { encoding: 'utf8' }).status;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// Ghép chuỗi lúc chạy để chính file test này không chứa chuỗi bị cấm.
const agentName = ['sp', 'dev', 'infra'].join('-');

describe('check-internal-files', () => {
  it('repo sạch thì đạt', () => {
    expect(run(tempRepo({ 'README.md': 'xin chào\n', 'a.ts': 'const csp = 1;\n' }))).toBe(0);
  });

  it('file nội bộ bị theo dõi (git add -f) thì từ chối', () => {
    expect(run(tempRepo({ 'PLAN-GD0.md': 'x\n' }, true))).toBe(1);
    expect(run(tempRepo({ 'ROADMAP.md': 'x\n' }, true))).toBe(1);
  });

  it('nội dung chứa tên vai trò nội bộ thì từ chối', () => {
    expect(run(tempRepo({ 'README.md': `do ${agentName} viết\n` }))).toBe(1);
  });

  it('chữ chỉ trợ lý AI, tác tử tự động, nhãn ước lượng nội bộ thì từ chối', () => {
    const words = [
      ['Cla', 'ude'].join(''),
      ['ag', 'ent'].join(''),
      ['[S', 'L]'].join(''),
      ['[S', 'L: chưa đo]'].join(''),
    ];
    for (const w of words) expect(run(tempRepo({ 'a.md': `x ${w} y\n` }))).toBe(1);
  });

  it('dòng có chuỗi trong danh sách ngoại lệ thì bỏ qua', () => {
    const ua = ['User-', 'Ag', 'ent'].join('');
    expect(run(tempRepo({ 'a.ts': `headers['${ua}'] = 'x';\n` }))).toBe(1);
    const dir = tempRepo({ 'a.ts': `headers['${ua}'] = 'x';\n` });
    spawnSync('mkdir', ['-p', join(dir, 'tooling')]);
    writeFileSync(join(dir, 'tooling', 'internal-files-allow.txt'), `${ua}\n`);
    git(dir, 'add', '.');
    expect(run(dir)).toBe(0);
  });

  it('ngoại lệ chỉ bỏ đúng cụm từ: dòng còn dấu vết khác vẫn bị bắt', () => {
    const ua = ['User-', 'Ag', 'ent'].join('');
    const ai = ['Cla', 'ude'].join('');
    const dir = tempRepo({
      'a.ts': `// ${ai} ${ua}\n`,
      'b.ts': `// ${ua} và một ${['ag', 'ent'].join('')}\n`,
    });
    spawnSync('mkdir', ['-p', join(dir, 'tooling')]);
    writeFileSync(join(dir, 'tooling', 'internal-files-allow.txt'), `${ua}\n`);
    git(dir, 'add', '.');
    const r = spawnSync('sh', [script, dir], { encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('a.ts:1');
    expect(r.stderr).toContain('b.ts:1');
  });

  it('IP dải 20.x của máy ảo thì từ chối; IP LAN, phiên bản 3 số thì đạt', () => {
    const ip = ['20', '205', '1', '7'].join('.');
    expect(run(tempRepo({ 'a.md': `ssh tới ${ip} để chạy\n` }))).toBe(1);
    expect(run(tempRepo({ 'a.md': `url http://${ip}:8000/\n` }))).toBe(1);
    expect(run(tempRepo({ 'a.ts': "const u = 'ws://192.168.1.5:8765';\n" }))).toBe(0);
    expect(run(tempRepo({ 'a.md': 'Node 20.11.1, bản 120.205.1.7.9\n' }))).toBe(0);
  });

  it('tên ngắn của máy ảo đứng riêng (mọi kiểu chữ) thì từ chối; nằm trong từ khác hoặc mã locale thì đạt', () => {
    for (const n of [
      ['h', 'k'],
      ['j', 'p'],
      ['k', 'r'],
    ].map((p) => p.join(''))) {
      expect(run(tempRepo({ 'a.md': `| ${n}, rảnh | 4/4 |\n` }))).toBe(1);
      expect(run(tempRepo({ 'a.md': `máy ảo \`${n}\`\n` }))).toBe(1);
      expect(run(tempRepo({ 'a.md': `máy ${n.toUpperCase()} rảnh\n` }))).toBe(1);
      const mixed = n.charAt(0).toUpperCase() + n.slice(1);
      expect(run(tempRepo({ 'a.md': `chạy trên ${mixed}\n` }))).toBe(1);
    }
    expect(run(tempRepo({ 'a.md': 'ko-KR, hkdf, jpeg, krb5, HKDF, JPEG\n' }))).toBe(0);
    expect(
      run(
        tempRepo({ 'a.md': 'ja-JP, en-HK, ja_JP.UTF-8, zh-Hant-HK, ko_KR\nko-KR ja-JP en-HK\n' }),
      ),
    ).toBe(0);
    // Dòng có mã locale vẫn bị bắt nếu còn tên máy đứng riêng.
    const host = ['k', 'r'].join('');
    expect(run(tempRepo({ 'a.md': `ko-KR trên ${host}\n` }))).toBe(1);
    // Mã ngôn ngữ không phân biệt hoa thường.
    expect(run(tempRepo({ 'a.md': 'EN-HK, Ko-KR, JA_JP\n' }))).toBe(0);
    // Tên máy dính mã vùng (gạch nối) không được coi là mã ngôn ngữ.
    // Dạng gạch dưới không bị bắt vì -w coi gạch dưới là chữ (cùng lý do với ko_KR).
    for (const [x, y, r] of [
      ['k', 'r', ['H', 'K'].join('')],
      ['j', 'p', ['J', 'P'].join('')],
      ['h', 'k', ['K', 'R'].join('')],
    ]) {
      expect(run(tempRepo({ 'a.md': `chạy ${x}${y}-${r} rồi\n` }))).toBe(1);
    }
  });

  it('ARCHITECTURE.md nội bộ bị theo dõi thì từ chối', () => {
    expect(run(tempRepo({ 'ARCHITECTURE.md': 'x\n' }))).toBe(1);
  });

  it('repo thật đạt', () => {
    expect(run(repoRoot)).toBe(0);
  });
});
