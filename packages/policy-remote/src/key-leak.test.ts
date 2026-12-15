// SPDX-License-Identifier: Apache-2.0
// Khoá chia sẻ không rò (mục duyệt 3.14, QC2 R3): đi qua các nhánh lỗi `unauthorized`, `load_failed` (URL sai,
// bridge đóng, quá hạn, sai giao thức), `busy`, `too_large`, mất kết nối, `protocol_error`, `spec_changed`; quét
// `JSON.stringify` của lỗi, sự kiện, trạng thái công khai và mọi dòng console, cùng mọi frame client gửi đi trừ
// frame `hello`. Không được có khoá mẫu, cũng không có token phiên do bridge cấp (trừ trong `hello`).
// Không quét chính đối tượng: `#key`, `#token` là trường private, `JSON.stringify` luôn bỏ qua nên quét cũng vô ích.
import { BRIDGE_MAX_MESSAGE_BYTES, type Observation, type PolicySpec } from '@faibotic/contracts';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { PolicyError } from './errors.ts';
import { encodeText } from './protocol.ts';
import {
  RemotePolicyRuntime,
  type ConnectionEvent,
  type RemotePolicyOptions,
} from './remote-policy-runtime.ts';
import type { BridgeSocketHandlers, SocketFactory } from './socket.ts';
import { FakeBridge } from './testing/fake-bridge.ts';

// Dựng lúc chạy: chuỗi khoá mẫu viết liền trong mã làm công cụ quét secret báo nhầm.
const KEY = ['khoa', 'mau', 'ro', 'ri', 'k'.repeat(24)].join('-');
const SCRIPTED_TOKEN = ['tok', 'kich', 'ban', 't'.repeat(16)].join('-');
const URL_OK = 'ws://127.0.0.1:8765/ws';

const SPEC: PolicySpec = {
  policyType: 'fake',
  stateNames: ['a.pos', 'b.pos'],
  actionNames: ['a.pos', 'b.pos'],
  cameras: [{ name: 'front', width: 4, height: 2 }],
  chunkSize: 3,
  nActionSteps: 2,
  fps: 30,
  needsTask: false,
};

function obs(tick: number): Observation {
  return {
    tick,
    tMs: tick * 33,
    state: new Float32Array([1, 2]),
    images: { front: { width: 4, height: 2, data: new Uint8Array(4 * 2 * 3) } },
  };
}

const CONSOLE = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const;

/** Mọi thứ đã quan sát được từ bên ngoài đối tượng. */
const seen: unknown[] = [];
/** Mọi frame client gửi đi. */
const frames: (string | Uint8Array)[] = [];
const spies: MockInstance[] = [];
const live: RemotePolicyRuntime[] = [];

beforeEach(() => {
  for (const m of CONSOLE) spies.push(vi.spyOn(console, m).mockImplementation(() => undefined));
});

afterEach(async () => {
  for (const p of live.splice(0)) await p.dispose();
  for (const s of spies.splice(0)) s.mockRestore();
  seen.length = 0;
  frames.length = 0;
});

/** Ghi lại mọi frame client gửi qua factory. */
function recording(f: SocketFactory): SocketFactory {
  return (url, h) => {
    const s = f(url, h);
    return {
      send: (d) => {
        frames.push(d);
        s.send(d);
      },
      close: (c) => s.close(c),
    };
  };
}

function make(
  extra: Partial<Omit<RemotePolicyOptions, 'socketFactory'>> & {
    readonly socketFactory: SocketFactory;
  },
) {
  const p = new RemotePolicyRuntime({
    url: URL_OK,
    credentials: { key: KEY },
    heartbeatMs: 0,
    connectTimeoutMs: 200,
    inferTimeoutMs: 200,
    ...extra,
    socketFactory: recording(extra.socketFactory),
  });
  p.onConnectionChange((e: ConnectionEvent) => seen.push(e));
  live.push(p);
  return p;
}

function status(p: RemotePolicyRuntime): unknown {
  return {
    kind: p.kind,
    spec: p.spec(),
    connected: p.connected,
    tokenExpiresAtMs: p.tokenExpiresAtMs,
    lastRoundTripMs: p.lastRoundTripMs,
  };
}

async function errorOf(pr: Promise<unknown>): Promise<PolicyError> {
  try {
    await pr;
  } catch (e) {
    expect(e).toBeInstanceOf(PolicyError);
    const err = e as PolicyError;
    seen.push({
      ...err,
      name: err.name,
      message: err.message,
      text: String(err),
      stack: err.stack,
    });
    return err;
  }
  throw new Error('không lỗi');
}

function isHello(f: string | Uint8Array): boolean {
  if (typeof f !== 'string') return false;
  try {
    return (JSON.parse(f) as { type?: unknown }).type === 'hello';
  } catch {
    return false;
  }
}

/** Quét mọi thứ đã thấy, trạng thái, console và frame gửi đi (trừ `hello`); `secrets` không được xuất hiện. */
function expectNoLeak(p: RemotePolicyRuntime, secrets: readonly string[]): void {
  const logged = spies.flatMap((s) => s.mock.calls.map((c) => c.map((a) => String(a)).join(' ')));
  const sent = frames
    .filter((f) => !isHello(f))
    .map((f) => (typeof f === 'string' ? f : Buffer.from(f).toString('latin1')));
  const dump = JSON.stringify({ seen, status: status(p), logged, sent });
  // Kiểm chính phép quét: đã thu được gì đó để quét.
  expect(seen.length).toBeGreaterThan(0);
  for (const s of secrets) expect(dump).not.toContain(s);
}

/** Socket đóng ngay khi mở (không nối được tới bridge). */
const refused: SocketFactory = (_url, h) => {
  setTimeout(() => h.onClose(1006), 0);
  return { send: () => undefined, close: () => undefined };
};

/** Socket mở nhưng bridge không bao giờ trả lời. */
const silent: SocketFactory = (_url, h) => {
  setTimeout(() => h.onOpen(), 0);
  return { send: () => undefined, close: () => undefined };
};

/**
 * Bridge theo kịch bản: trả `firstReply` cho `hello` (mặc định `welcome` với `maxMessageBytes`), rồi trả
 * `laterReply` cho mọi frame sau đó.
 */
function scripted(opts: {
  firstReply?: string;
  maxMessageBytes?: number;
  laterReply?: string;
}): SocketFactory {
  return (_url, h: BridgeSocketHandlers) => {
    let open = true;
    let n = 0;
    setTimeout(() => h.onOpen(), 0);
    const reply = (d: string): void => {
      setTimeout(() => {
        if (open) h.onMessage(d);
      }, 0);
    };
    return {
      send: () => {
        if (n++ === 0) {
          reply(
            opts.firstReply ??
              encodeText({
                type: 'welcome',
                v: 1,
                token: SCRIPTED_TOKEN,
                expiresAtMs: 1,
                spec: SPEC,
                maxMessageBytes: opts.maxMessageBytes ?? BRIDGE_MAX_MESSAGE_BYTES,
              }),
          );
        } else if (opts.laterReply !== undefined) {
          reply(opts.laterReply);
        }
      },
      close: () => {
        open = false;
      },
    };
  };
}

describe('khoá không rò qua lỗi, sự kiện, trạng thái, log, frame gửi đi', () => {
  it('unauthorized: bridge từ chối khoá', async () => {
    const bridge = new FakeBridge({ key: 'khoa-khac-cua-bridge-0123456789', spec: SPEC });
    const p = make({ socketFactory: bridge.factory });
    const e = await errorOf(p.load());
    expect(e.code).toBe('policy.unauthorized');
    // Khoá có trong frame hello: phép quét có dữ liệu thật để bỏ qua.
    expect(frames.some((f) => isHello(f) && typeof f === 'string' && f.includes(KEY))).toBe(true);
    expectNoLeak(p, [KEY]);
  });

  it('load_failed: URL sai mang khoá trong query, không mở kết nối', async () => {
    const bridge = new FakeBridge({ key: KEY, spec: SPEC });
    const url = `wss://x.ts.net/ws?key=${KEY}`;
    const p = make({ socketFactory: bridge.factory, url });
    const e = await errorOf(p.load());
    expect(e.code).toBe('policy.load_failed');
    expect(e.detail['urlReason']).toBe('query');
    expect(bridge.urls).toHaveLength(0);
    expectNoLeak(p, [KEY, url]);
  });

  it('load_failed: không nối được, bridge đóng 4500, quá hạn', async () => {
    const closing: SocketFactory = (_url, h) => {
      setTimeout(() => h.onOpen(), 0);
      return {
        send: () => setTimeout(() => h.onClose(4500), 0),
        close: () => undefined,
      };
    };
    for (const socketFactory of [refused, closing, silent]) {
      const p = make({ socketFactory });
      const e = await errorOf(p.load());
      expect(e.code).toBe('policy.load_failed');
      expectNoLeak(p, [KEY]);
    }
  });

  it('load_failed protocol_error: thông điệp đầu của bridge sai dạng', async () => {
    const p = make({ socketFactory: scripted({ firstReply: 'khong-phai-json' }) });
    const e = await errorOf(p.load());
    expect(e.code).toBe('policy.load_failed');
    expect(e.detail['reason']).toBe('protocol_error');
    expectNoLeak(p, [KEY]);
  });

  it('protocol_error sau welcome: bridge trả loại lạ, mất kết nối', async () => {
    const p = make({
      socketFactory: scripted({ laterReply: encodeText({ type: 'pong', v: 1, seq: 1 }) + 'x' }),
    });
    await p.load();
    const e = await errorOf(p.infer(obs(0)));
    expect(e.code).toBe('policy.disconnected');
    expect(e.detail['reason']).toBe('protocol_error');
    expect(seen.some((x) => (x as ConnectionEvent).connected === false)).toBe(true);
    expectNoLeak(p, [KEY, SCRIPTED_TOKEN]);
  });

  it('too_large: quan sát vượt maxMessageBytes của bridge', async () => {
    const p = make({ socketFactory: scripted({ maxMessageBytes: 16 }) });
    await p.load();
    const e = await errorOf(p.infer(obs(0)));
    expect(e.code).toBe('policy.inference_failed');
    expect(e.detail['reason']).toBe('too_large');
    expectNoLeak(p, [KEY, SCRIPTED_TOKEN]);
  });

  it('busy: gọi chồng infer', async () => {
    const bridge = new FakeBridge({ key: KEY, spec: SPEC, inferMs: 20 });
    const p = make({ socketFactory: bridge.factory });
    await p.load();
    const first = p.infer(obs(0));
    const e = await errorOf(p.infer(obs(0)));
    expect(e.code).toBe('policy.busy');
    await first;
    expect(frames.some((f) => typeof f !== 'string')).toBe(true);
    expectNoLeak(p, [KEY, 'tok-1']);
  });

  it('spec_changed: bridge khởi động lại với model khác', async () => {
    const bridge = new FakeBridge({ key: KEY, spec: SPEC });
    const p = make({ socketFactory: bridge.factory });
    await p.load();
    bridge.setSpec({ ...SPEC, chunkSize: 7 });
    bridge.closeAll(1001);
    const e = await errorOf(p.infer(obs(0)));
    expect(e.code).toBe('policy.disconnected');
    expect(e.detail['reason']).toBe('spec_changed');
    expectNoLeak(p, [KEY, 'tok-1']);
  });

  it('mất kết nối giữa infer, rồi token bị thu hồi khi nối lại', async () => {
    const bridge = new FakeBridge({ key: KEY, spec: SPEC, inferMs: 50 });
    const p = make({ socketFactory: bridge.factory });
    await p.load();
    const pending = errorOf(p.infer(obs(0)));
    await new Promise((r) => setTimeout(r, 5));
    bridge.closeAll(1001);
    expect((await pending).code).toBe('policy.disconnected');
    bridge.revokeTokens();
    const e = await errorOf(p.infer(obs(1)));
    expect(e.code).toBe('policy.unauthorized');
    expect(seen.some((x) => (x as ConnectionEvent).connected === false)).toBe(true);
    expectNoLeak(p, [KEY, 'tok-1']);
  });

  it('kiểm chính phép quét: khoá trong log hoặc trong frame không phải hello thì bị bắt', () => {
    const p = make({ socketFactory: silent });
    seen.push({ x: 1 });
    expectNoLeak(p, [KEY]);
    console.warn('lộ', KEY);
    expect(() => expectNoLeak(p, [KEY])).toThrow();
    for (const s of spies) s.mockClear();
    expectNoLeak(p, [KEY]);
    frames.push(new TextEncoder().encode(`FBR1${KEY}`));
    expect(() => expectNoLeak(p, [KEY])).toThrow();
  });
});
