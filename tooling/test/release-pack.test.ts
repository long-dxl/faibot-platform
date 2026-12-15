// SPDX-License-Identifier: Apache-2.0
// Phát hành, phần không cần host: mỗi tag semver đóng gói đúng một lần thành bản bất biến có SHA256SUMS,
// SBOM và NOTICE; tag sai dạng, tag khác phiên bản Studio, thiếu SBOM, thư mục đã có đều bị từ chối.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LEROBOT_VERSION,
  checksums,
  listFiles,
  pack,
  tarball,
  verifyPackage,
  versionFromTag,
} from '../release-pack.mjs';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'release-pack-'));
  dirs.push(dir);
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  return dir;
}

const COMMIT = 'a'.repeat(40);
// GNU tar và sha256sum (máy Linux, runner CI); macOS dùng bsdtar nên bỏ các phần cần chúng.
const gnuTar = /GNU tar/.test(spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout ?? '');
const hasSha256sum = spawnSync('sha256sum', ['--version']).status === 0;
const SBOM = JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.7', components: [] });

function repo(version = '1.2.3') {
  return tree({
    'apps/studio/package.json': JSON.stringify({ name: '@faibotic/studio', version }),
    'apps/studio/dist/index.html':
      '<!doctype html><script type="module" src="/assets/a.js"></script>',
    'apps/studio/dist/assets/a.js': 'export {};\n',
    LICENSE: 'Apache License 2.0\n',
    NOTICE: 'Faibotic Core\n',
    'sbom.cdx.json': SBOM,
    'notice-deps.txt': 'react 19.3.1 MIT\n',
  });
}

function opts(root: string, over: Partial<Parameters<typeof pack>[0]> = {}) {
  return {
    root,
    tag: 'v1.2.3',
    commit: COMMIT,
    dist: join(root, 'apps/studio/dist'),
    sbom: join(root, 'sbom.cdx.json'),
    noticeDeps: join(root, 'notice-deps.txt'),
    out: join(root, 'out'),
    bridgeHosts: [],
    hostHeaders: { netlify: '/*\n  X: y\n', vercel: '{}\n' },
    contractsVersion: 2,
    ...over,
  };
}

describe('release.tag', () => {
  it('nhận semver có tiền tố v, kể cả bản thử; từ chối dạng khác', () => {
    expect(versionFromTag('v0.1.0')).toBe('0.1.0');
    expect(versionFromTag('v1.20.3-rc.1')).toBe('1.20.3-rc.1');
    for (const bad of [
      '1.2.3',
      'v1.2',
      'v01.2.3',
      'v1.2.3+build.5',
      'v1.2.3-',
      'v1.2.3-01',
      'vX.Y.Z',
    ])
      expect(() => versionFromTag(bad), bad).toThrow(/không đúng dạng/);
  });
});

describe('release.pack', () => {
  it('đóng gói đủ thành phần; release.json ghi phiên bản, commit, LeRobot; SHA256SUMS khớp', () => {
    const root = repo();
    const { dir, version } = pack(opts(root));
    expect(version).toBe('1.2.3');
    expect(listFiles(dir)).toEqual([
      'LICENSE',
      'NOTICE',
      'SHA256SUMS',
      'host/_headers',
      'host/vercel.json',
      'sbom.cdx.json',
      'site/assets/a.js',
      'site/index.html',
      'site/release.json',
    ]);
    const rel = JSON.parse(readFileSync(join(dir, 'site/release.json'), 'utf8')) as unknown;
    expect(rel).toEqual({
      name: '@faibotic/studio',
      version: '1.2.3',
      tag: 'v1.2.3',
      commit: COMMIT,
      lerobot: LEROBOT_VERSION,
      contractsVersion: 2,
      bridgeHosts: [],
    });
    expect(LEROBOT_VERSION).toBe('0.6.1');
    expect(readFileSync(join(dir, 'NOTICE'), 'utf8')).toBe(
      'Faibotic Core\n\nThird-party npm packages shipped in this build:\n\nreact 19.3.1 MIT\n',
    );
    expect(verifyPackage(dir)).toEqual([]);
    // Đúng định dạng của `sha256sum -c`.
    if (!hasSha256sum) return;
    const r = spawnSync('sha256sum', ['-c', '--quiet', 'SHA256SUMS'], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it('sửa, thêm hoặc xoá một file sau khi đóng gói thì verify báo lỗi', () => {
    const { dir } = pack(opts(repo()));
    writeFileSync(join(dir, 'site/assets/a.js'), 'export const x = 1;\n');
    writeFileSync(join(dir, 'site/extra.js'), '');
    rmSync(join(dir, 'LICENSE'));
    expect(verifyPackage(dir).sort()).toEqual([
      'file không có trong SHA256SUMS: site/extra.js',
      'hash lệch: site/assets/a.js',
      'thiếu file: LICENSE',
    ]);
  });

  it('từ chối: tag sai dạng, tag khác phiên bản Studio, thiếu SBOM, SBOM sai dạng, thiếu NOTICE deps, thiếu build', () => {
    const root = repo();
    expect(() => pack(opts(root, { tag: '1.2.3' }))).toThrow(/không đúng dạng/);
    expect(() => pack(opts(root, { tag: 'v1.2.4' }))).toThrow(/khác phiên bản @faibotic\/studio/);
    expect(() => pack(opts(root, { sbom: join(root, 'none.json') }))).toThrow(/thiếu SBOM/);
    writeFileSync(join(root, 'bad.json'), '{"spdxVersion":"SPDX-2.3"}');
    expect(() => pack(opts(root, { sbom: join(root, 'bad.json') }))).toThrow(/CycloneDX/);
    expect(() => pack(opts(root, { noticeDeps: join(root, 'none.txt') }))).toThrow(/NOTICE/);
    expect(() => pack(opts(root, { dist: join(root, 'nodist') }))).toThrow(/thiếu bản build/);
    expect(() => pack(opts(root, { commit: 'abc' }))).toThrow(/SHA 40 hex/);
  });

  it('thư mục gói đã có thì dừng, không ghi đè (bản phát hành bất biến)', () => {
    const root = repo();
    const { dir } = pack(opts(root));
    const before = checksums(dir);
    expect(() => pack(opts(root))).toThrow(/đã có/);
    expect(checksums(dir)).toBe(before);
  });

  it('hai tag liên tiếp cho hai gói riêng; gói cũ không đổi', () => {
    const root = repo('1.2.3');
    const a = pack(opts(root));
    const sumsA = readFileSync(join(a.dir, 'SHA256SUMS'), 'utf8');
    writeFileSync(
      join(root, 'apps/studio/package.json'),
      JSON.stringify({ name: '@faibotic/studio', version: '1.2.4' }),
    );
    const b = pack(opts(root, { tag: 'v1.2.4', commit: 'b'.repeat(40) }));
    expect(b.dir).not.toBe(a.dir);
    expect(readFileSync(join(a.dir, 'SHA256SUMS'), 'utf8')).toBe(sumsA);
    expect(verifyPackage(a.dir)).toEqual([]);
    expect(verifyPackage(b.dir)).toEqual([]);
  });

  it.skipIf(!gnuTar)('tarball lặp lại được: đóng gói hai lần cùng đầu vào cho cùng hash', () => {
    const r1 = repo();
    const r2 = repo();
    const t1 = tarball(pack(opts(r1, { out: join(r1, 'o') })).dir, 1_700_000_000);
    const t2 = tarball(pack(opts(r2, { out: join(r2, 'o') })).dir, 1_700_000_000);
    expect(readFileSync(t1).equals(readFileSync(t2))).toBe(true);
    expect(() => tarball(join(r1, 'o/faibotic-studio-1.2.3'), 1)).toThrow(/đã có/);
  });
});
