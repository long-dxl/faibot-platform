// SPDX-License-Identifier: Apache-2.0
// Header bảo mật, phần tĩnh: bản build Studio chạy được dưới CSP đã chốt mà không cần nới (không inline, không eval);
// chính sách header không có từ khoá nới lỏng, connect-src chỉ gồm host đã chốt.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CONNECT_SRC_BASE,
  checkDist,
  evalUses,
  htmlProblems,
  parseCsp,
  policyProblems,
} from '../check-dist-csp.mjs';
import source from '../security-headers.json' with { type: 'json' };
import { parseBridgeHosts, securityHeaders } from '../vite-security-headers.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function dist(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'dist-csp-'));
  dirs.push(dir);
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  return dir;
}

const GOOD_HTML = [
  '<!doctype html><html lang="vi"><head>',
  '<link rel="icon" href="data:," />',
  '<script type="module" crossorigin src="/assets/index-a1.js"></script>',
  '<link rel="stylesheet" crossorigin href="/assets/index-b2.css">',
  '</head><body><div id="root"></div><noscript>Cần JavaScript.</noscript></body></html>',
].join('\n');

const headers = securityHeaders(undefined, []);

describe('csp.policy', () => {
  it('header của repo đạt: không unsafe-*, script-src chỉ self + wasm-unsafe-eval, connect-src đã chốt', () => {
    expect(policyProblems(headers)).toEqual([]);
    expect(source.contentSecurityPolicy['connect-src']).toEqual(CONNECT_SRC_BASE);
    const csp = parseCsp(headers['Content-Security-Policy'] ?? '');
    expect(csp.get('script-src')).toEqual(["'self'", "'wasm-unsafe-eval'"]);
  });

  it('thêm unsafe-inline, unsafe-eval, nguồn trần hay host lạ vào connect-src thì bị từ chối', () => {
    const bad = (csp: string) => policyProblems({ ...headers, 'Content-Security-Policy': csp });
    const base = headers['Content-Security-Policy'] ?? '';
    expect(
      bad(base.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'")).join(),
    ).toMatch(/unsafe-inline/);
    expect(
      bad(base.replace("script-src 'self'", "script-src 'self' 'unsafe-eval'")).join(),
    ).toMatch(/unsafe-eval/);
    expect(bad(base.replace("connect-src 'self'", "connect-src 'self' wss:")).join()).toMatch(
      /nguồn trần wss:/,
    );
    expect(
      bad(base.replace("connect-src 'self'", "connect-src 'self' https://evil.example")).join(),
    ).toMatch(/connect-src/);
    expect(bad(`${base}; style-src 'self' 'unsafe-inline'`).join()).toMatch(/style-src/);
    expect(bad(base.replace("worker-src 'self' blob:", "worker-src 'self' data:")).join()).toMatch(
      /data: chỉ cho img-src/,
    );
  });

  it('host bridge khai lúc build được nhận đúng những host đó, không hơn', () => {
    const extra = parseBridgeHosts('wss://bridge.lab.example.edu');
    const h = securityHeaders(undefined, extra);
    expect(policyProblems(h, extra)).toEqual([]);
    expect(policyProblems(h, [])).not.toEqual([]);
  });

  it('Permissions-Policy thiếu serial=(self) hoặc mở usb thì bị từ chối; bật COOP/COEP thì bị từ chối', () => {
    expect(
      policyProblems({ ...headers, 'Permissions-Policy': 'serial=*, camera=(self), usb=()' }),
    ).toEqual(['Permissions-Policy: thiếu serial=(self)']);
    expect(
      policyProblems({
        ...headers,
        'Permissions-Policy': 'serial=(self), camera=(self), usb=(self)',
      }),
    ).toEqual(['Permissions-Policy: thiếu usb=()']);
    expect(
      policyProblems({ ...headers, 'Cross-Origin-Embedder-Policy': 'require-corp' }),
    ).toHaveLength(1);
  });
});

describe('csp.html', () => {
  it('index.html kiểu Vite build đạt', () => {
    expect(htmlProblems(GOOD_HTML)).toEqual([]);
  });

  it('script inline, handler inline, style inline, meta CSP, tài nguyên khác origin bị bắt', () => {
    expect(htmlProblems('<script>window.x=1</script>')).toEqual(['script inline: window.x=1']);
    expect(htmlProblems('<body onload="go()">')).toEqual(['thuộc tính onload (handler inline)']);
    expect(htmlProblems('<style>a{}</style>')).toEqual(['thẻ <style> inline']);
    expect(htmlProblems('<div style="color:red">')).toEqual(['thuộc tính style inline']);
    expect(
      htmlProblems('<meta http-equiv="Content-Security-Policy" content="default-src *">'),
    ).toHaveLength(1);
    expect(htmlProblems('<script src="https://cdn.example.com/x.js"></script>')).toEqual([
      'tài nguyên khác origin: https://cdn.example.com/x.js',
    ]);
    expect(htmlProblems('<link href="//fonts.example.com/a.css">')).toHaveLength(1);
  });
});

describe('csp.eval', () => {
  it('bắt eval, new Function, Function("…"), setTimeout(chuỗi); bỏ qua tên trùng một phần', () => {
    expect(
      evalUses(
        'eval("1"); new Function("a","return a"); Function("return this")(); setTimeout("x()",1)',
      ),
    ).toEqual([
      { name: 'eval(', count: 1 },
      { name: 'new Function(', count: 1 },
      { name: 'Function("…")', count: 1 },
      { name: 'setTimeout(chuỗi)', count: 1 },
    ]);
    expect(evalUses('obj.eval(x); myeval(x); setTimeout(fn, 1); class Function2 {}')).toEqual([]);
  });

  it('dist có chunk dùng eval thì checkDist báo, dist sạch thì đạt', () => {
    const clean = dist({ 'index.html': GOOD_HTML, 'assets/index-a1.js': 'export const a = 1;' });
    expect(checkDist(clean, headers)).toEqual([]);
    const dirty = dist({
      'index.html': GOOD_HTML,
      'assets/index-a1.js': 'export const a = new Function("return 1");',
    });
    expect(checkDist(dirty, headers)).toEqual([
      "assets/index-a1.js: new Function( ×1 cần 'unsafe-eval'",
    ]);
    expect(checkDist(dist({}), headers)[0]).toMatch(/không có .*index\.html/);
  });
});
