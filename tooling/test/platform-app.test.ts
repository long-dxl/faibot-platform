// SPDX-License-Identifier: Apache-2.0
// Platform bản dùng thử (`PLATFORM_APP=1`): biến build, header (connect-src chỉ 'self', serial=()), THIRD_PARTY từ
// SBOM, đóng gói có SHA256SUMS; bản build sai base, thiếu policy mẫu hay header nới lỏng đều bị từ chối.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PLATFORM_APP_BASE, platformAppEnabled, platformAppHeaders } from '../platform-app.ts';
import {
  TRIAL_ROBOTS,
  packTrial,
  thirdPartyText,
  trialNoticeText,
  trialDistProblems,
  trialPolicyProblems,
  trialDirTextProblems,
  trialTextProblems,
} from '../platform-app-pack.mjs';
import { verifyPackage } from '../release-pack.mjs';
import { securityHeaders } from '../vite-security-headers.ts';

const ROOT = join(import.meta.dirname, '../..');
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'platform-app-'));
  dirs.push(dir);
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  return dir;
}

const GOOD_DIST = {
  'index.html':
    '<!doctype html><html><head><script type="module" src="/platform/app/assets/index-a.js"></script></head><body></body></html>',
  'assets/index-a.js': 'console.log(1);',
  'demo/policy-mau/model.onnx': 'onnx',
  'demo/policy-mau/model.policy.json': '{}',
};

const BOM = {
  bomFormat: 'CycloneDX',
  components: [
    { name: 'react', version: '19.3.1', licenses: [{ license: { id: 'MIT' } }] },
    { group: '@huggingface', name: 'hub', version: '2.0.0', licenses: [{ expression: 'MIT' }] },
    { name: 'la', version: '1.0.0' },
  ],
};

describe('biến build PLATFORM_APP', () => {
  it('chỉ 1 bật; 0 hoặc vắng tắt; giá trị lạ, bridge hay runtime giả đi kèm là lỗi', () => {
    expect(platformAppEnabled({})).toBe(false);
    expect(platformAppEnabled({ PLATFORM_APP: '0' })).toBe(false);
    expect(platformAppEnabled({ PLATFORM_APP: '1' })).toBe(true);
    expect(() => platformAppEnabled({ PLATFORM_APP: 'yes' })).toThrow();
    expect(() =>
      platformAppEnabled({ PLATFORM_APP: '1', FAIBOTIC_BRIDGE_HOSTS: 'wss://a.b.example.edu' }),
    ).toThrow();
    expect(() => platformAppEnabled({ PLATFORM_APP: '1', VITE_STUDIO_RUNTIME: 'fake' })).toThrow();
    expect(PLATFORM_APP_BASE).toBe('/platform/app/');
  });
});

describe('header bản dùng thử', () => {
  const h = platformAppHeaders();

  it('connect-src chỉ chính origin; phần còn lại như bản thường; serial=() usb=()', () => {
    const csp = h['Content-Security-Policy'] ?? '';
    expect(csp).toBe(
      "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; " +
        "img-src 'self' blob: data:; worker-src 'self' blob:; object-src 'none'; " +
        "base-uri 'self'; form-action 'self'; frame-ancestors 'self'",
    );
    expect(h['Permissions-Policy']).toBe('serial=(), camera=(self), usb=()');
    expect(h['Cross-Origin-Opener-Policy']).toBeUndefined();
    expect(trialPolicyProblems(h)).toEqual([]);
  });

  it('header của bản thường (có Hugging Face, bridge, serial=(self)) bị từ chối', () => {
    const p = trialPolicyProblems(securityHeaders(undefined, []));
    expect(p.some((x) => x.startsWith('connect-src'))).toBe(true);
    expect(p).toContain('Permissions-Policy: thiếu serial=()');
  });
});

describe('đóng gói', () => {
  it('THIRD_PARTY từ SBOM: tên@phiên bản và license, xếp theo tên', () => {
    const t = thirdPartyText(BOM);
    expect(t).toContain('@huggingface/hub@2.0.0  MIT');
    expect(t).toContain('react@19.3.1  MIT');
    expect(t).toContain('la@1.0.0  không khai license');
    expect(t.indexOf('@huggingface')).toBeLessThan(t.indexOf('react@'));
    expect(() => thirdPartyText({ bomFormat: 'SPDX' })).toThrow();
  });

  it('bản build sai base, thiếu policy mẫu, có eval: báo lỗi', () => {
    expect(trialDistProblems(tree(GOOD_DIST))).toEqual([]);
    const bad = tree({
      'index.html': '<script type="module" src="/assets/index-a.js"></script>',
      'assets/index-a.js': 'eval("1")',
    });
    const p = trialDistProblems(bad);
    expect(p.some((x) => x.includes('/platform/app/'))).toBe(true);
    expect(p.some((x) => x.includes('eval('))).toBe(true);
    expect(p).toContain('thiếu demo/policy-mau/model.onnx');
  });

  it('bản build có lưới Faibot M1 (m1, m1-lite) hay chunk cảnh M1: báo lỗi; lưới SO-101 thì được', () => {
    const p = trialDistProblems(
      tree({
        ...GOOD_DIST,
        'assets/so101-DAvzKd1y.glb': 'x',
        'assets/m1-BbRDdiSj.glb': 'x',
        'assets/m1-lite-Ab12.glb': 'x',
        'assets/m1-scene-Cd34.js': '',
      }),
    );
    expect(p.filter((x) => x.includes('lưới 3D'))).toEqual([
      'assets/m1-BbRDdiSj.glb: lưới 3D không thuộc bản dùng thử (chỉ có SO-101)',
      'assets/m1-lite-Ab12.glb: lưới 3D không thuộc bản dùng thử (chỉ có SO-101)',
    ]);
    expect(p.some((x) => x.startsWith('assets/m1-scene-Cd34.js'))).toBe(true);
    expect(trialDistProblems(tree({ ...GOOD_DIST, 'assets/so101-x.glb': 'x' }))).toEqual([]);
  });

  it('NOTICE bản dùng thử: có SO-101 Menagerie và font OFL trỏ vào site/, không còn mục Faibot M1, M1 bản gọn, bridge', () => {
    const t = trialNoticeText(readFileSync(join(ROOT, 'NOTICE'), 'utf8'));
    expect(t).toMatch(/^Platform \(trial build\)/);
    expect(t).toContain('Menagerie "robotstudio_so101"');
    expect(t).toContain('licenses/OFL-montserrat.txt');
    expect(t).toContain('licenses/OFL-jetbrains-mono.txt');
    expect(t).toContain('LICENSE.txt of this site');
    expect(t).not.toMatch(
      /m1\.glb|m1-lite\.glb|AlohaMini|policy-bridge|packages\/ui-tokens\/fonts\/\w/,
    );
    expect(() => trialNoticeText('Faibotic Core\n\n- khác\n')).toThrow(/font/);
  });

  it('gói có site, NOTICE.txt, THIRD_PARTY.txt, HEADERS.md, SHA256SUMS khớp; đóng gói lại thì dừng', () => {
    const dist = tree(GOOD_DIST);
    const work = tree({ 'sbom.json': JSON.stringify(BOM), 'deps.txt': '- react@19.3.1 (MIT)\n' });
    const out = join(work, 'goi');
    const opts = {
      root: ROOT,
      dist,
      commit: 'a'.repeat(40),
      sbom: join(work, 'sbom.json'),
      noticeDeps: join(work, 'deps.txt'),
      out,
      headers: platformAppHeaders(),
    };
    packTrial(opts);
    expect(verifyPackage(out)).toEqual([]);
    expect(readFileSync(join(out, 'site/NOTICE.txt'), 'utf8')).toContain('- react@19.3.1 (MIT)');
    expect(readFileSync(join(out, 'site/THIRD_PARTY.txt'), 'utf8')).toContain('react@19.3.1  MIT');
    expect(readFileSync(join(out, 'site/LICENSE.txt'), 'utf8')).toContain('Apache License');
    for (const f of ['licenses/OFL-montserrat.txt', 'licenses/OFL-jetbrains-mono.txt'])
      expect(readFileSync(join(out, 'site', f), 'utf8')).toMatch(/SIL OPEN FONT LICENSE/i);
    expect(readFileSync(join(out, 'site/NOTICE.txt'), 'utf8')).not.toMatch(/m1\.glb/);
    const meta = JSON.parse(readFileSync(join(out, 'site/platform-app.json'), 'utf8')) as {
      robots: { type: string }[];
    };
    expect(meta.robots.map((r) => r.type)).toEqual(['so101_follower']);
    expect(meta.robots).toEqual(TRIAL_ROBOTS);
    const doc = readFileSync(join(out, 'HEADERS.md'), 'utf8');
    expect(doc).toContain(
      `Content-Security-Policy: ${platformAppHeaders()['Content-Security-Policy']}`,
    );
    expect(doc).toContain('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(() => packTrial(opts)).toThrow(/đã có/);
    expect(() =>
      packTrial({ ...opts, out: join(work, 'x'), headers: securityHeaders(undefined, []) }),
    ).toThrow(/connect-src/);
  });
});

describe('chữ cấm trong gói công khai', () => {
  it('bắt "Faibotic Platform", "qua cổng USB" ở mọi file văn bản', () => {
    expect(trialTextProblems('a.txt', 'Faibotic Platform bản thử')).toHaveLength(1);
    expect(
      trialTextProblems('assets/i.js', 'x=`Nối tay thật qua cổng USB cần bản Platform.`'),
    ).toHaveLength(1);
    expect(trialTextProblems('a.txt', 'Platform (trial build) chạy với robot ảo.')).toEqual([]);
  });

  it('JS: bắt "Studio" là chữ hiển thị (đứng một mình, JSX, aria-label, giữa câu, cuối câu)', () => {
    for (const js of [
      'children:"Studio"',
      "title:'Studio'",
      'children:`Studio`',
      '"aria-label":"Mở Studio"',
      'children:`Studio lưu file trên máy này.`',
      'children:`giảm nhịp tab Studio. Episode`',
      'children:`Chốt dataset: Studio đóng bộ ghi`',
      '<title>Studio</title>',
      'x=`nhịp tab Studio`',
    ])
      expect(trialTextProblems('assets/index.js', js), js).toHaveLength(1);
  });

  it('JS: không bắt định danh mã (useStudio, StudioSnapshot, new Studio, class Studio, thuộc tính)', () => {
    for (const js of [
      'function useStudio(e){return e}',
      'let StudioSnapshot=1;',
      'const a=new Studio(b);',
      'class Studio{constructor(){}}',
      'class X extends Studio{}',
      'if(a instanceof Studio)b()',
      'e.Studio=1,f={Studio:2},g(Studio)',
      'lazyStudio(()=>1);restartStudio(s)',
    ])
      expect(trialTextProblems('assets/index.js', js), js).toEqual([]);
  });

  it('file văn bản (NOTICE, HEADERS, JSON, HTML): "Studio" đứng thành từ; tên riêng TheRobotStudio thì được', () => {
    expect(
      trialTextProblems('site/NOTICE.txt', '(also used by the Studio 3D view)\nthe Studio release'),
    ).toHaveLength(2);
    expect(trialTextProblems('HEADERS.md', 'không HF Jobs; Studio cũng không cần')).toHaveLength(1);
    expect(trialTextProblems('site/index.html', '<title>Faibotic Studio</title>')).toHaveLength(1);
    expect(
      trialTextProblems('site/NOTICE.txt', "so101_new_calib.xml in TheRobotStudio's SO-ARM100"),
    ).toEqual([]);
  });

  it('quét thư mục: bỏ file nhị phân; sbom chỉ quét metadata.component', () => {
    const dir = tree({
      'site/assets/so101-a.glb': 'Studio',
      'site/assets/i.js': 'children:`Studio lưu`',
      'sbom.cdx.json': JSON.stringify({
        metadata: { component: { description: 'Faibotic Studio: ứng dụng web' } },
        components: [{ name: 'x', description: 'Visual Studio Code extension' }],
      }),
    });
    expect(trialDirTextProblems(dir).map((p) => p.split(':')[0])).toEqual([
      'sbom.cdx.json#metadata.component',
      'site/assets/i.js',
    ]);
  });

  it('nguồn của gói (NOTICE, HEADERS.md, platform-app.json, THIRD_PARTY) sạch chữ cấm', () => {
    const notice = trialNoticeText(readFileSync(join(ROOT, 'NOTICE'), 'utf8'));
    expect(trialTextProblems('site/NOTICE.txt', notice)).toEqual([]);
    expect(trialTextProblems('THIRD_PARTY.txt', thirdPartyText(BOM))).toEqual([]);
  });

  it('đóng gói từ chối bản build còn chữ cấm, không ghi byte nào', () => {
    const dist = tree({ ...GOOD_DIST, 'assets/index-a.js': 'x={children:`tab Studio.`}' });
    const work = tree({ 'sbom.json': JSON.stringify(BOM), 'deps.txt': '- react@19.3.1 (MIT)\n' });
    const out = join(work, 'goi');
    expect(() =>
      packTrial({
        root: ROOT,
        dist,
        commit: 'a'.repeat(40),
        sbom: join(work, 'sbom.json'),
        noticeDeps: join(work, 'deps.txt'),
        out,
        headers: platformAppHeaders(),
      }),
    ).toThrow(/Studio/);
    expect(existsSync(out)).toBe(false);
  });

  // Gói cũ để chứng minh test đỏ; đặt PLATFORM_APP_OLD=<thư mục gói> khi chạy, vắng thì bỏ qua.
  const OLD = process.env.PLATFORM_APP_OLD ?? join(ROOT, '../core-dist/platform-app-4627b4e');
  it.skipIf(!existsSync(OLD))('gói cũ 4627b4e (còn Studio, qua cổng USB) bị chặn', () => {
    const p = trialDirTextProblems(OLD);
    expect(p.some((x) => x.includes('qua cổng USB'))).toBe(true);
    expect(p.some((x) => x.startsWith('site/NOTICE.txt') && x.includes('Studio'))).toBe(true);
    expect(p.some((x) => x.startsWith('HEADERS.md'))).toBe(true);
  });
});
