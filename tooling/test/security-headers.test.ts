// SPDX-License-Identifier: Apache-2.0
// WP-004: header bảo mật sinh đúng từ một nguồn; plugin gắn header cho vite preview.
// T0.4 đầy đủ (Playwright đọc header trên bản preview) nằm ở e2e của Studio.
import { describe, expect, it } from 'vitest';
import { headersFrom, render } from '../gen-host-headers.mjs';
import source from '../security-headers.json' with { type: 'json' };
import {
  BRIDGE_LOCAL_PORT,
  parseBridgeHosts,
  securityHeaders,
  viteSecurityHeaders,
} from '../vite-security-headers.ts';

const EXPECTED_CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; " +
  "connect-src 'self' https://huggingface.co https://*.hf.co wss://*.hf.jobs wss://*.ts.net ws://localhost:8765 ws://127.0.0.1:8765; " +
  "img-src 'self' blob: data:; worker-src 'self' blob:; object-src 'none'; " +
  "base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

describe('security headers', () => {
  const h = securityHeaders();

  it('CSP: connect-src cố định, không có unsafe-inline/unsafe-eval, không cho ws: LAN', () => {
    expect(h['Content-Security-Policy']).toBe(EXPECTED_CSP);
    expect(h['Content-Security-Policy']).not.toMatch(
      /'unsafe-inline'|'unsafe-eval'|\bwss?:(?!\/\/)/,
    );
  });

  it('CSP: wss chỉ cho host đã chốt, không có wss: trần cho mọi host', () => {
    const connect = (h['Content-Security-Policy'] ?? '')
      .split('; ')
      .find((d) => d.startsWith('connect-src '))
      ?.split(' ')
      .slice(1);
    expect(connect).not.toContain('wss:');
    expect(connect?.filter((s) => s.startsWith('wss'))).toEqual([
      'wss://*.hf.jobs',
      'wss://*.ts.net',
    ]);
    expect(connect?.some((s) => s === '*' || s === 'https:' || s === 'http:')).toBe(false);
    // ws chỉ cho bridge cùng máy ở cổng mặc định, không cho LAN hay mọi cổng.
    expect(connect?.filter((s) => s.startsWith('ws:'))).toEqual([
      `ws://localhost:${BRIDGE_LOCAL_PORT}`,
      `ws://127.0.0.1:${BRIDGE_LOCAL_PORT}`,
    ]);
    expect(BRIDGE_LOCAL_PORT).toBe(8765);
  });

  it('CSP: upload lên Hub (xet) qua được connect-src; không mở host lưu trữ dùng chung', () => {
    const connect =
      (h['Content-Security-Policy'] ?? '')
        .split('; ')
        .find((d) => d.startsWith('connect-src '))
        ?.split(' ')
        .slice(1) ?? [];
    // Khớp nguồn kiểu host của CSP3: scheme trùng, host trùng hoặc `*.` khớp mọi tên con (nhiều cấp).
    const allowed = (url: string): boolean => {
      const u = new URL(url);
      return connect.some((src) => {
        const m = /^(https|wss?):\/\/(\*\.)?([a-z0-9.-]+)(?::(\d+))?$/.exec(src);
        if (m === null || `${m[1]}:` !== u.protocol || (m[4] ?? '') !== u.port) return false;
        return m[2] === undefined ? u.hostname === m[3] : u.hostname.endsWith(`.${m[3]}`);
      });
    };
    // Các lời gọi của `commitIter` (@huggingface/hub 2.17.11) khi Hub trả `transfer: xet`: preupload, lô LFS,
    // token ghi xet và commit trên Hub; xorb và shard gửi tới `casUrl` do Hub trả (đo 22/11/2026). Tải về đi
    // qua CDN dưới hf.co.
    for (const url of [
      'https://huggingface.co/api/datasets/lab/demo/preupload/main',
      'https://huggingface.co/datasets/lab/demo.git/info/lfs/objects/batch',
      'https://huggingface.co/api/datasets/lab/demo/xet-write-token/main',
      'https://huggingface.co/api/datasets/lab/demo/commit/main',
      'https://cas-server.xethub.hf.co/v1/xorbs/default/abc',
      'https://cas-server.xethub.hf.co/v1/shards',
      'https://us.aws.cdn.hf.co/xet-bridge-us/abc/def',
    ]) {
      expect(allowed(url), url).toBe(true);
    }
    // Tên trông giống mà không thuộc Hub thì không qua.
    for (const url of [
      'https://hf.co.example.com/x',
      'https://evilhf.co/x',
      'https://huggingface.co.example.com/x',
      'http://huggingface.co/x',
      'https://any-bucket.s3.amazonaws.com/x',
      'https://s3.amazonaws.com/any-bucket/x',
    ]) {
      expect(allowed(url), url).toBe(false);
    }
    // Ai cũng tạo được bucket hay tên con dưới các miền này: không có mục nào trong connect-src trỏ tới đó.
    expect(
      connect.filter((s) =>
        /amazonaws\.com|cloudfront\.net|googleapis\.com|windows\.net|r2\.dev|cloudflarestorage\.com/.test(
          s,
        ),
      ),
    ).toEqual([]);
    expect(connect.filter((s) => s.startsWith('https:'))).toEqual([
      'https://huggingface.co',
      'https://*.hf.co',
    ]);
  });

  it('Permissions-Policy: serial và camera chỉ cho chính origin, tắt usb', () => {
    expect(h['Permissions-Policy']).toBe('serial=(self), camera=(self), usb=()');
  });

  it('không bật COOP/COEP', () => {
    expect(Object.keys(h)).not.toContain('Cross-Origin-Opener-Policy');
    expect(Object.keys(h)).not.toContain('Cross-Origin-Embedder-Policy');
  });

  it('cấu hình host sinh ra khớp plugin', () => {
    expect(headersFrom(source)).toEqual(h);
    const vercel = JSON.parse(render('vercel', h)) as {
      headers: { source: string; headers: { key: string; value: string }[] }[];
    };
    expect(vercel.headers[0]?.headers).toContainEqual({
      key: 'Permissions-Policy',
      value: 'serial=(self), camera=(self), usb=()',
    });
    expect(render('netlify', h)).toContain(`  Content-Security-Policy: ${EXPECTED_CSP}`);
  });

  it('plugin gắn header cho preview, dev chỉ khi bật', () => {
    type Mw = (
      req: unknown,
      res: { setHeader(n: string, v: string): void },
      next: () => void,
    ) => void;
    const collect = (hook: 'configurePreviewServer' | 'configureServer', dev?: boolean) => {
      const mws: Mw[] = [];
      const plugin = viteSecurityHeaders(dev === undefined ? {} : { dev });
      const fn = plugin[hook] as (s: { middlewares: { use(m: Mw): void } }) => void;
      fn({ middlewares: { use: (m) => mws.push(m) } });
      const set: Record<string, string> = {};
      let nexted = false;
      for (const m of mws) m({}, { setHeader: (n, v) => (set[n] = v) }, () => (nexted = true));
      return { count: mws.length, set, nexted };
    };
    const preview = collect('configurePreviewServer');
    expect(preview.set).toEqual(h);
    expect(preview.nexted).toBe(true);
    expect(collect('configureServer').count).toBe(0);
    expect(collect('configureServer', true).set).toEqual(h);
  });
});

describe('FAIBOTIC_BRIDGE_HOSTS', () => {
  it('mặc định rỗng: không thêm host nào', () => {
    expect(parseBridgeHosts(undefined)).toEqual([]);
    expect(parseBridgeHosts('')).toEqual([]);
    expect(securityHeaders(source, [])['Content-Security-Policy']).toBe(EXPECTED_CSP);
  });

  it.each([
    ['wss://bridge.lab.example.edu', ['wss://bridge.lab.example.edu']],
    ['wss://*.tunnel.example.org', ['wss://*.tunnel.example.org']],
    ['wss://*.lab.example.edu', ['wss://*.lab.example.edu']],
    ['wss://bridge.github.io', ['wss://bridge.github.io']],
    ['wss://gpu-1.lab.example.edu:8443', ['wss://gpu-1.lab.example.edu:8443']],
    ['wss://bridge.example.edu:1', ['wss://bridge.example.edu:1']],
    ['wss://bridge.example.edu:65535', ['wss://bridge.example.edu:65535']],
    ['wss://a.example.edu,wss://b.example.edu', ['wss://a.example.edu', 'wss://b.example.edu']],
    ['wss://a.example.edu,wss://a.example.edu', ['wss://a.example.edu']],
    ['ws://localhost:9000', ['ws://localhost:9000']],
    ['ws://127.0.0.1:9000', ['ws://127.0.0.1:9000']],
  ])('nhận %s', (raw, expected) => {
    expect(parseBridgeHosts(raw)).toEqual(expected);
  });

  it.each([
    ['*', '`*` trần'],
    ['wss:', 'scheme trần'],
    ['wss://*', '`*` trần'],
    ['wss://*.com', 'wildcard quá rộng'],
    ['wss://bridge.example.edu:0', 'cổng 0'],
    ['wss://bridge.example.edu:65536', 'cổng > 65535'],
    ['wss://bridge.example.edu:99999', 'cổng 5 chữ số quá lớn'],
    ['wss://bridge.example.edu:08443', 'số 0 đứng đầu'],
    ['wss://bridge.example.edu:', 'cổng rỗng'],
    ['wss://bridge.example.edu:84a', 'cổng không phải số'],
    ['ws://localhost:0', 'localhost cổng 0'],
    ['ws://localhost:*', 'localhost mọi cổng'],
    ['ws://127.0.0.1:*', '127.0.0.1 mọi cổng'],
    ['ws://localhost', 'localhost thiếu cổng'],
    ['ws://localhost:070000', 'localhost cổng sai'],
    ['wss://*.example.edu', 'wildcard trên 2 nhãn'],
    ['wss://*.co.uk', 'wildcard trên hậu tố công cộng 2 nhãn'],
    ['wss://*.github.io', 'wildcard trên github.io'],
    ['wss://*.pages.dev', 'wildcard trên pages.dev'],
    ['wss://*.vercel.app', 'wildcard trên vercel.app'],
    ['wss://*.lab.github.io', 'wildcard dưới github.io dù đủ 3 nhãn'],
    ['wss://*.x.pages.dev', 'wildcard dưới pages.dev'],
    ['wss://*.x.vercel.app', 'wildcard dưới vercel.app'],
    ['wss://*.x.netlify.app', 'wildcard dưới netlify.app'],
    ['wss://*.x.trycloudflare.com', 'wildcard dưới trycloudflare.com'],
    ['wss://*.x.ngrok.io', 'wildcard dưới ngrok.io'],
    ['wss://*.x.ngrok-free.app', 'wildcard dưới ngrok-free.app'],
    ['wss://*.x.herokuapp.com', 'wildcard dưới herokuapp.com'],
    ['wss://*.x.web.app', 'wildcard dưới web.app'],
    ['wss://*.x.firebaseapp.com', 'wildcard dưới firebaseapp.com'],
    ['wss://*.x.workers.dev', 'wildcard dưới workers.dev'],
    ['wss://*.*.example.com', 'wildcard nhiều cấp'],
    ['ws://192.168.1.5:8000', 'ws LAN'],
    ['ws://bridge.example.com', 'ws ngoài localhost'],
    ['https://bridge.example.com', 'https:'],
    ['http://bridge.example.com', 'scheme khác'],
    ['bridge.example.com', 'thiếu scheme'],
    ['wss://bridge.example.com/ws', 'có đường dẫn'],
    ['wss://Bridge.Example.com', 'chữ hoa'],
    ['wss://a.example.com; script-src *', 'chèn directive bằng ;'],
    ['wss://a.example.com;script-src', 'chèn directive không khoảng trắng'],
    ['wss://a.example.com wss://b.example.com', 'khoảng trắng'],
    ["wss://a.example.com'", 'dấu nháy'],
    ['wss://a.example.com,', 'mục rỗng ở cuối'],
    [' wss://a.example.com', 'khoảng trắng đầu'],
  ])('từ chối %s (%s)', (raw) => {
    expect(() => parseBridgeHosts(raw)).toThrow(/FAIBOTIC_BRIDGE_HOSTS/);
  });

  it('host thêm nối vào cuối connect-src, các directive khác giữ nguyên', () => {
    const csp = securityHeaders(source, ['wss://bridge.lab.example.edu'])[
      'Content-Security-Policy'
    ];
    expect(csp).toBe(
      EXPECTED_CSP.replace(
        'ws://127.0.0.1:8765;',
        'ws://127.0.0.1:8765 wss://bridge.lab.example.edu;',
      ),
    );
  });

  it('plugin in ra danh sách host thêm khi build; giá trị sai làm build lỗi', () => {
    const run = (raw: string | undefined): string[] => {
      const logs: string[] = [];
      const old = process.env.FAIBOTIC_BRIDGE_HOSTS;
      if (raw === undefined) delete process.env.FAIBOTIC_BRIDGE_HOSTS;
      else process.env.FAIBOTIC_BRIDGE_HOSTS = raw;
      try {
        const hook = viteSecurityHeaders().configResolved as (c: {
          logger: { info(m: string): void };
        }) => void;
        hook({ logger: { info: (m) => logs.push(m) } });
      } finally {
        if (old === undefined) delete process.env.FAIBOTIC_BRIDGE_HOSTS;
        else process.env.FAIBOTIC_BRIDGE_HOSTS = old;
      }
      return logs;
    };
    expect(run(undefined)).toEqual([
      '[security-headers] FAIBOTIC_BRIDGE_HOSTS: không có host bridge thêm',
    ]);
    expect(run('wss://bridge.lab.example.edu')).toEqual([
      '[security-headers] FAIBOTIC_BRIDGE_HOSTS: thêm wss://bridge.lab.example.edu',
    ]);
    expect(() => run('wss:')).toThrow(/bị từ chối/);
  });
});
