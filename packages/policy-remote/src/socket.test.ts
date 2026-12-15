// SPDX-License-Identifier: Apache-2.0
// Host bị `connect-src` chặn (mục duyệt 3.14, điểm b): cả hai cách trình duyệt báo (ném `SecurityError` khi tạo,
// hoặc sự kiện `error` rồi `close` 1006) đều ra `policy.load_failed`, `reason: closed`, `closeCode: 1006`.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PolicyError } from './errors.ts';
import { RemotePolicyRuntime } from './remote-policy-runtime.ts';

const KEY = 'khoa-chia-se-cua-lab-0123456789';

/** WebSocket giả: ném ngay khi tạo, như trình duyệt chặn URL đồng bộ. */
class ThrowingWebSocket {
  constructor() {
    throw new DOMException('Refused to connect: violates connect-src', 'SecurityError');
  }
}

/** WebSocket giả: tạo được, rồi `error` và `close` 1006, như trình duyệt chặn sau khi tạo. */
class BlockedWebSocket extends EventTarget {
  binaryType = 'blob';
  constructor() {
    super();
    setTimeout(() => {
      this.dispatchEvent(new Event('error'));
      this.dispatchEvent(Object.assign(new Event('close'), { code: 1006 }));
    }, 0);
  }
  send(): void {
    throw new Error('chưa mở');
  }
  close(): void {
    // không làm gì
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('host bị connect-src chặn', () => {
  it.each([
    ['ném SecurityError khi tạo', ThrowingWebSocket],
    ['error rồi close 1006', BlockedWebSocket],
  ])('%s: policy.load_failed, reason closed, closeCode 1006, không lộ khoá', async (_n, Ws) => {
    vi.stubGlobal('WebSocket', Ws);
    const p = new RemotePolicyRuntime({
      url: 'wss://x.ts.net/ws',
      credentials: { key: KEY },
      heartbeatMs: 0,
      connectTimeoutMs: 500,
    });
    let err: unknown;
    try {
      await p.load();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PolicyError);
    const e = err as PolicyError;
    expect(e.code).toBe('policy.load_failed');
    expect(e.retryable).toBe(true);
    expect(e.detail).toEqual({ closeCode: 1006, reason: 'closed' });
    expect(JSON.stringify({ ...e, message: e.message })).not.toContain(KEY);
    await p.dispose();
  });
});
