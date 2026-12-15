// SPDX-License-Identifier: Apache-2.0
// `checkBridgeUrl`: kiểm URL bridge lúc chạy theo `BridgeUrl` và `connect-src` của bản build (mục duyệt 3.14).
// Mỗi ca từ chối khoá đúng `reason`, để bỏ một điều kiện kiểm nào cũng làm test đỏ.
import { readFileSync } from 'node:fs';
import { BRIDGE_LOCAL_HOSTS } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import {
  BRIDGE_CONNECT_SRC_DEFAULT,
  checkBridgeUrl,
  isBridgeUrl,
  type BridgeUrlRejectReason,
} from './bridge-url.ts';
import * as index from './index.ts';

function reasonOf(url: string, connectSrc?: readonly string[]): BridgeUrlRejectReason | null {
  return checkBridgeUrl(url, connectSrc)?.detail.reason ?? null;
}

describe('checkBridgeUrl: bộ ca bắt buộc từ chối (QC2 R3)', () => {
  it('wss://a@b.com/ws: có user', () => {
    expect(reasonOf('wss://a@b.com/ws')).toBe('userinfo');
  });
  it('wss://b.com?key=1/ws: có query', () => {
    expect(reasonOf('wss://b.com?key=1/ws')).toBe('query');
  });
  it('wss://b.com#x/ws: có fragment', () => {
    expect(reasonOf('wss://b.com#x/ws')).toBe('fragment');
  });
  it('wss://evil.com/x/ws: sai đường dẫn', () => {
    expect(reasonOf('wss://evil.com/x/ws')).toBe('path');
  });
  it('wss://EVIL.COM./ws: chữ hoa', () => {
    expect(reasonOf('wss://EVIL.COM./ws')).toBe('not_canonical');
  });
  it('wss://[::1]:1/ws: IPv6', () => {
    expect(reasonOf('wss://[::1]:1/ws')).toBe('ipv6');
  });
  it('wss:///ws: không có host (URL đọc thành host "ws", đường dẫn "/")', () => {
    expect(reasonOf('wss:///ws')).toBe('path');
  });
  it('ws://localhost:0/ws: cổng 0', () => {
    expect(reasonOf('ws://localhost:0/ws')).toBe('port');
  });
  it('ws://localhost:99999/ws: cổng vượt 65535', () => {
    expect(reasonOf('ws://localhost:99999/ws')).toBe('malformed');
  });
  it('ws://localhost:1e3/ws: cổng không phải số nguyên', () => {
    expect(reasonOf('ws://localhost:1e3/ws')).toBe('malformed');
  });
  it('ws://localhost.evil.com:8765/ws: ws tới host ngoài BRIDGE_LOCAL_HOSTS', () => {
    expect(reasonOf('ws://localhost.evil.com:8765/ws')).toBe('scheme');
  });
  it('ws://localhost@evil.com:8765/ws: "localhost" nằm ở phần user', () => {
    expect(reasonOf('ws://localhost@evil.com:8765/ws')).toBe('userinfo');
  });
  it('cổng localhost khác 8765 khi connect-src không có cổng đó', () => {
    expect(reasonOf('ws://localhost:9000/ws')).toBe('not_allowed');
    expect(reasonOf('ws://127.0.0.1:8766/ws')).toBe('not_allowed');
  });
});

describe('checkBridgeUrl: từng điều kiện', () => {
  it('chỉ có mật khẩu, user rỗng', () => {
    expect(reasonOf('wss://:p@x.ts.net/ws')).toBe('userinfo');
  });
  it('dạng không chuẩn: chữ hoa, số 0 đầu cổng, IPv4 viết tắt, cổng mặc định ghi rõ, %2e', () => {
    for (const url of [
      'wss://X.ts.net/ws',
      'WSS://x.ts.net/ws',
      'ws://LOCALHOST:8765/ws',
      'ws://localhost:08765/ws',
      'ws://127.1:8765/ws',
      'wss://x.ts.net:443/ws',
      'wss://x.ts.net%2e/ws',
    ]) {
      expect(reasonOf(url), url).toBe('not_canonical');
    }
  });
  it('nhãn rỗng: wss://.hf.jobs/ws (khớp nhầm *.hf.jobs nếu không chặn)', () => {
    expect(reasonOf('wss://.hf.jobs/ws')).toBe('empty_label');
  });
  it('nhãn rỗng: wss://x..hf.jobs/ws', () => {
    expect(reasonOf('wss://x..hf.jobs/ws')).toBe('empty_label');
  });
  it('dấu chấm cuối', () => {
    expect(reasonOf('wss://x.ts.net./ws')).toBe('trailing_dot');
  });
  it('IPv6 cả qua ws://', () => {
    expect(reasonOf('ws://[::1]:8765/ws', ['ws://[::1]:8765'])).toBe('ipv6');
  });
  it('wss cổng 0', () => {
    expect(reasonOf('wss://x.ts.net:0/ws', ['wss://*.ts.net:0'])).toBe('port');
  });
  it('ws:// localhost không ghi cổng', () => {
    expect(reasonOf('ws://localhost/ws', ['ws://localhost'])).toBe('port');
  });
  it('scheme khác ws:, wss:', () => {
    expect(reasonOf('https://x.ts.net/ws')).toBe('scheme');
    expect(reasonOf('http://localhost:8765/ws')).toBe('scheme');
  });
  it('ws LAN và ws tới host công khai', () => {
    expect(reasonOf('ws://192.168.1.5:8765/ws', ['ws://192.168.1.5:8765'])).toBe('scheme');
    expect(reasonOf('ws://x.ts.net:8765/ws', ['ws://x.ts.net:8765'])).toBe('scheme');
  });
  it('wss tới host ngoài connect-src', () => {
    expect(reasonOf('wss://evil.com/ws')).toBe('not_allowed');
  });
});

describe('checkBridgeUrl: so với connect-src theo luật CSP', () => {
  it('ca hợp lệ với connect-src mặc định', () => {
    for (const url of [
      'wss://x.hf.jobs/ws',
      'wss://x.ts.net/ws',
      'wss://gpu-lab.tail1234.ts.net/ws',
      'ws://localhost:8765/ws',
      'ws://127.0.0.1:8765/ws',
    ]) {
      expect(checkBridgeUrl(url), url).toBeNull();
      expect(isBridgeUrl(url), url).toBe(true);
    }
  });
  it('`*.` không khớp chính tên miền gốc hay tên chỉ trùng đuôi chữ', () => {
    expect(reasonOf('wss://ts.net/ws')).toBe('not_allowed');
    expect(reasonOf('wss://evilts.net/ws')).toBe('not_allowed');
    expect(reasonOf('wss://x.ts.net.evil.com/ws')).toBe('not_allowed');
  });
  it('mục không ghi cổng chỉ khớp cổng mặc định; mục ghi cổng chỉ khớp đúng cổng đó', () => {
    expect(reasonOf('wss://x.ts.net:8443/ws')).toBe('not_allowed');
    const src = ['wss://bridge.lab.example.edu:8443'];
    expect(reasonOf('wss://bridge.lab.example.edu:8443/ws', src)).toBeNull();
    expect(reasonOf('wss://bridge.lab.example.edu:9443/ws', src)).toBe('not_allowed');
    expect(reasonOf('wss://bridge.lab.example.edu/ws', src)).toBe('not_allowed');
    expect(
      reasonOf('wss://bridge.lab.example.edu/ws', ['wss://bridge.lab.example.edu:443']),
    ).toBeNull();
  });
  it('host cụ thể chỉ khớp đúng host đó; scheme phải trùng', () => {
    const src = ['wss://bridge.lab.example.edu'];
    expect(reasonOf('wss://bridge.lab.example.edu/ws', src)).toBeNull();
    expect(reasonOf('wss://x.bridge.lab.example.edu/ws', src)).toBe('not_allowed');
    expect(reasonOf('wss://localhost:8765/ws', ['ws://localhost:8765'])).toBe('not_allowed');
  });
  it('bản build thêm cổng localhost (FAIBOTIC_BRIDGE_HOSTS): chỉ đúng host và cổng đó', () => {
    const src = [...BRIDGE_CONNECT_SRC_DEFAULT, 'ws://localhost:9000'];
    expect(reasonOf('ws://localhost:9000/ws', src)).toBeNull();
    expect(reasonOf('ws://127.0.0.1:9000/ws', src)).toBe('not_allowed');
  });
  it("mục không phải ws:/wss: ('self', https:, `*`) không mở đường cho bridge", () => {
    const src = ["'self'", 'https://huggingface.co', 'https://*.hf.co', '*', 'wss:', 'wss://*'];
    expect(reasonOf('wss://x.ts.net/ws', src)).toBe('not_allowed');
    expect(reasonOf('ws://localhost:8765/ws', src)).toBe('not_allowed');
  });
  it('connect-src rỗng: không gì qua', () => {
    expect(reasonOf('wss://x.ts.net/ws', [])).toBe('not_allowed');
  });
});

describe('checkBridgeUrl: lỗi', () => {
  it('mã runtime.invalid_argument, field url, không retryable; message không chứa URL hay phần nào của nó', () => {
    const secret = 'bi-mat-trong-query-0123456789';
    for (const url of [
      `wss://x.ts.net/ws?key=${secret}`,
      `wss://x.ts.net/ws#${secret}`,
      `wss://${secret}@x.ts.net/ws`,
      `wss://${secret}.evil.com/ws`,
      `wss://x.ts.net/${secret}`,
      `ws://localhost:${secret}/ws`,
    ]) {
      const e = checkBridgeUrl(url);
      expect(e?.code, url).toBe('runtime.invalid_argument');
      expect(e?.retryable).toBe(false);
      expect(e?.detail.field).toBe('url');
      expect(JSON.stringify(e)).not.toContain(secret);
    }
  });
});

describe('khớp với cấu hình build và hợp đồng', () => {
  it('BRIDGE_CONNECT_SRC_DEFAULT trùng các mục ws:/wss: trong connect-src của tooling/security-headers.json', () => {
    const json = JSON.parse(
      readFileSync(new URL('../../../tooling/security-headers.json', import.meta.url), 'utf8'),
    ) as { contentSecurityPolicy: Record<string, string[]> };
    const ws = (json.contentSecurityPolicy['connect-src'] ?? []).filter((s) => /^wss?:/.test(s));
    expect([...BRIDGE_CONNECT_SRC_DEFAULT]).toEqual(ws);
  });
  it('ws:// trong mặc định chỉ tới BRIDGE_LOCAL_HOSTS', () => {
    const local = BRIDGE_CONNECT_SRC_DEFAULT.filter((s) => s.startsWith('ws://')).map(
      (s) => new URL(s).hostname,
    );
    expect(local.sort()).toEqual([...BRIDGE_LOCAL_HOSTS].sort());
  });
  it('index xuất checkBridgeUrl, isBridgeUrl, BRIDGE_CONNECT_SRC_DEFAULT', () => {
    expect(index.checkBridgeUrl).toBe(checkBridgeUrl);
    expect(index.isBridgeUrl).toBe(isBridgeUrl);
    expect(index.BRIDGE_CONNECT_SRC_DEFAULT).toBe(BRIDGE_CONNECT_SRC_DEFAULT);
  });
});
