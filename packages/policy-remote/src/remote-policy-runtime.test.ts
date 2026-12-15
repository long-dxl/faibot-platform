// SPDX-License-Identifier: Apache-2.0
// `RemotePolicyRuntime` trên bridge giả trong bộ nhớ: hợp đồng C11 (cùng các ca của bộ test hợp đồng trong
// `packages/policy/src/testing`), xác thực, mất kết nối, nối lại, đổi model.
import type {
  Observation,
  PolicyConnectionEvent,
  PolicyRuntime,
  PolicySpec,
} from '@faibotic/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { PolicyError } from './errors.ts';
import { encodePng } from './image-encoder.ts';
import { checkBridgeUrl } from './bridge-url.ts';
import { RemotePolicyRuntime, type RemotePolicyOptions } from './remote-policy-runtime.ts';
import { FakeBridge } from './testing/fake-bridge.ts';

const KEY = 'khoa-chia-se-cua-lab-0123456789';
const URL_OK = 'ws://127.0.0.1:8765/ws';

const SPEC: PolicySpec = {
  policyType: 'fake',
  stateNames: ['a.pos', 'b.pos', 'c.pos'],
  actionNames: ['a.pos', 'b.pos', 'c.pos'],
  cameras: [{ name: 'front', width: 8, height: 6 }],
  chunkSize: 10,
  nActionSteps: 5,
  fps: 30,
  needsTask: false,
};

function observation(spec: PolicySpec, tick: number, seed = 1): Observation {
  const state = new Float32Array(spec.stateNames.length).map((_, i) => seed * 10 + i);
  const images: Record<string, { width: number; height: number; data: Uint8Array }> = {};
  for (const c of spec.cameras) {
    images[c.name] = {
      width: c.width,
      height: c.height,
      data: new Uint8Array(c.width * c.height * 3).fill(seed),
    };
  }
  return { tick, tMs: tick * 33.333, state, images };
}

const live: RemotePolicyRuntime[] = [];

function make(bridge: FakeBridge, extra: Partial<RemotePolicyOptions> = {}): RemotePolicyRuntime {
  const p = new RemotePolicyRuntime({
    url: URL_OK,
    credentials: { key: KEY },
    socketFactory: bridge.factory,
    heartbeatMs: 0,
    ...extra,
  });
  live.push(p);
  return p;
}

async function errorOf(p: Promise<unknown>): Promise<PolicyError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(PolicyError);
    return e as PolicyError;
  }
  throw new Error('không lỗi');
}

afterEach(async () => {
  for (const p of live.splice(0)) await p.dispose();
});

describe('hợp đồng PolicyRuntime: RemotePolicyRuntime', () => {
  it('spec() null trước load; load trả chữ ký của bridge, gọi lại trả chữ ký cũ', async () => {
    const p = make(new FakeBridge({ key: KEY, spec: SPEC }));
    expect(p.kind).toBe('remote');
    expect(p.spec()).toBeNull();
    const s = await p.load();
    expect(s).toEqual(SPEC);
    expect(await p.load()).toBe(s);
    expect(p.connected).toBe(true);
  });

  it('infer trước load: policy.not_loaded', async () => {
    const p = make(new FakeBridge({ key: KEY, spec: SPEC }));
    expect((await errorOf(p.infer(observation(SPEC, 0)))).code).toBe('policy.not_loaded');
  });

  it('cụm đúng chiều, đúng tick, đúng giá trị', async () => {
    const p = make(new FakeBridge({ key: KEY, spec: SPEC }));
    await p.load();
    const c = await p.infer(observation(SPEC, 42, 2));
    expect(c.tick).toBe(42);
    expect(c.steps).toBe(10);
    expect(c.actionDim).toBe(3);
    expect(c.actions).toBeInstanceOf(Float32Array);
    expect(c.actions[0]).toBeCloseTo(20.1, 5);
    expect(c.actions[9 * 3 + 2]).toBeCloseTo(22 + 1.0, 5);
    expect(p.lastRoundTripMs).not.toBeNull();
  });

  it('quan sát sai chiều: policy.shape_mismatch, không gửi gì', async () => {
    const bridge = new FakeBridge({ key: KEY, spec: SPEC });
    const p = make(bridge);
    await p.load();
    const sent = bridge.received.length;
    const ok = observation(SPEC, 0);
    expect((await errorOf(p.infer({ ...ok, state: new Float32Array(4) }))).code).toBe(
      'policy.shape_mismatch',
    );
    expect((await errorOf(p.infer({ ...ok, images: {} }))).code).toBe('policy.shape_mismatch');
    const small = { width: 4, height: 6, data: new Uint8Array(72) };
    expect((await errorOf(p.infer({ ...ok, images: { front: small } }))).code).toBe(
      'policy.shape_mismatch',
    );
    expect(bridge.received.length).toBe(sent);
  });

  it('gọi chồng: policy.busy', async () => {
    const p = make(new FakeBridge({ key: KEY, spec: SPEC, inferMs: 20 }));
    await p.load();
    const first = p.infer(observation(SPEC, 0));
    const second = errorOf(p.infer(observation(SPEC, 1)));
    await first;
    expect((await second).code).toBe('policy.busy');
  });

  it('signal đã huỷ hoặc huỷ giữa chừng: policy.aborted', async () => {
    const p = make(new FakeBridge({ key: KEY, spec: SPEC, inferMs: 50 }));
    await p.load();
    const done = new AbortController();
    done.abort();
    expect((await errorOf(p.infer(observation(SPEC, 0), done.signal))).code).toBe('policy.aborted');
    const ctl = new AbortController();
    const pending = errorOf(p.infer(observation(SPEC, 0), ctl.signal));
    setTimeout(() => {
      ctl.abort();
    }, 5);
    expect((await pending).code).toBe('policy.aborted');
  });

  it('reset báo bridge; dispose rồi thì policy.disposed; dispose hai lần không lỗi', async () => {
    const bridge = new FakeBridge({ key: KEY, spec: SPEC });
    const p = make(bridge);
    await p.load();
    const before = bridge.resets;
    await expect(p.reset()).resolves.toBeUndefined();
    expect(bridge.resets).toBe(before + 1);
    await p.dispose();
    await p.dispose();
    expect(p.spec()).toBeNull();
    expect((await errorOf(p.infer(observation(SPEC, 0)))).code).toBe('policy.disposed');
    expect(bridge.openConnections).toBe(0);
  });

  it('quá hạn: policy.timeout', async () => {
    const bridge = new FakeBridge({ key: KEY, spec: SPEC });
    const p = make(bridge, { inferTimeoutMs: 30 });
    await p.load();
    bridge.silent = true;
    expect((await errorOf(p.infer(observation(SPEC, 0)))).code).toBe('policy.timeout');
  });
});

describe('xác thực và URL (T6.6 phía client)', () => {
  it('khoá sai: policy.unauthorized, không retryable', async () => {
    const p = make(new FakeBridge({ key: KEY, spec: SPEC }), { credentials: { key: 'sai' } });
    const e = await errorOf(p.load());
    expect(e.code).toBe('policy.unauthorized');
    expect(e.detail['reason']).toBe('unauthorized');
    expect(e.retryable).toBe(false);
    expect(JSON.stringify(e.detail) + e.message).not.toContain('sai');
  });

  it('khoá chỉ đi trong thông điệp đầu, không trong URL; sau welcome khoá bị xoá, nối lại bằng token', async () => {
    const bridge = new FakeBridge({ key: KEY, spec: SPEC });
    const p = make(bridge);
    await p.load();
    expect(bridge.urls.every((u) => !u.includes(KEY))).toBe(true);
    const withKey = bridge.received.filter((m) => typeof m === 'string' && m.includes(KEY));
    expect(withKey).toHaveLength(1);
    bridge.closeAll();
    await p.infer(observation(SPEC, 1));
    const hellos = bridge.received.filter(
      (m) => typeof m === 'string' && m.includes('"type":"hello"'),
    );
    expect(hellos).toHaveLength(2);
    expect(hellos[1]).toContain('"token"');
    expect(hellos[1]).not.toContain(KEY);
  });

  it.each([
    ['ws://192.168.1.5:8765/ws', 'scheme'],
    ['https://bridge.example.ts.net/ws', 'scheme'],
    [`wss://bridge.example.ts.net/ws?key=${KEY}`, 'query'],
    ['wss://u:p@bridge.example.ts.net/ws', 'userinfo'],
    ['wss://bridge.example.ts.net/', 'path'],
    ['ws://[::1]:8765/ws', 'ipv6'],
    ['ws://localhost:9000/ws', 'not_allowed'],
    ['khong-phai-url', 'malformed'],
  ])('load từ chối URL %s (%s), không mở kết nối, lỗi không chứa URL', async (url, reason) => {
    expect(checkBridgeUrl(url)?.detail.reason).toBe(reason);
    const bridge = new FakeBridge({ key: KEY, spec: SPEC });
    const e = await errorOf(make(bridge, { url }).load());
    expect(e.code).toBe('policy.load_failed');
    expect(e.detail['reason']).toBe('bad_url');
    expect(e.detail['urlReason']).toBe(reason);
    expect(JSON.stringify({ ...e, message: e.message })).not.toContain(url);
    expect(bridge.urls).toHaveLength(0);
  });

  it('connectSrc của bản build mở thêm cổng localhost', async () => {
    const bridge = new FakeBridge({ key: KEY, spec: SPEC });
    const p = make(bridge, { url: 'ws://localhost:9000/ws', connectSrc: ['ws://localhost:9000'] });
    await p.load();
    expect(bridge.urls).toEqual(['ws://localhost:9000/ws']);
  });

  it('token bị thu hồi khi nối lại: policy.unauthorized, không thử lại mãi', async () => {
    const bridge = new FakeBridge({ key: KEY, spec: SPEC });
    const p = make(bridge);
    await p.load();
    bridge.revokeTokens();
    bridge.closeAll();
    const e = await errorOf(p.infer(observation(SPEC, 0)));
    expect(e.code).toBe('policy.unauthorized');
    expect(e.retryable).toBe(false);
    expect(e.detail['reason']).toBe('unauthorized');
    const e2 = await errorOf(p.infer(observation(SPEC, 0)));
    expect(e2.code).toBe('policy.unauthorized');
    expect(e2.detail['reason']).toBe('unauthorized');
    const hellos = bridge.received.filter(
      (m) => typeof m === 'string' && m.includes('"type":"hello"'),
    );
    expect(hellos).toHaveLength(2); // lần thứ hai không gửi gì: không còn khoá hay token
  });
});

describe('mất kết nối (T6.4 phía client)', () => {
  it('đứt khi đang chờ cụm: từ chối ngay bằng policy.disconnected và báo sự kiện', async () => {
    const bridge = new FakeBridge({ key: KEY, spec: SPEC, inferMs: 1000 });
    const p = make(bridge);
    await p.load();
    const events: boolean[] = [];
    p.onConnectionChange((e) => events.push(e.connected));
    const pending = errorOf(p.infer(observation(SPEC, 0)));
    await new Promise((r) => setTimeout(r, 10));
    const t0 = performance.now();
    bridge.closeAll(1006);
    const e = await pending;
    const dt = performance.now() - t0;
    expect(e.code).toBe('policy.disconnected');
    expect(e.retryable).toBe(true);
    expect(dt).toBeLessThan(50);
    expect(events).toEqual([false]);
  });

  it('bridge im lặng quá staleMs: coi là mất kết nối nhờ nhịp ping', async () => {
    const bridge = new FakeBridge({ key: KEY, spec: SPEC });
    const p = make(bridge, { heartbeatMs: 20, staleMs: 100 });
    await p.load();
    const lost = new Promise<number>((resolve) => {
      const t0 = performance.now();
      p.onConnectionChange((e) => {
        if (!e.connected) resolve(performance.now() - t0);
      });
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(p.connected).toBe(true); // pong giữ kết nối sống
    bridge.silent = true;
    const dt = await lost;
    expect(dt).toBeLessThan(400);
    expect(p.connected).toBe(false);
  });

  it('bridge khởi động lại với model khác: từ chối, không chạy tiếp', async () => {
    const bridge = new FakeBridge({ key: KEY, spec: SPEC });
    const p = make(bridge);
    await p.load();
    bridge.closeAll();
    bridge.setSpec({ ...SPEC, chunkSize: 20 });
    const e = await errorOf(p.infer(observation(SPEC, 0)));
    expect(e.code).toBe('policy.disconnected');
    expect(e.detail['reason']).toBe('spec_changed');
  });

  it('phiên khác thay phiên này: báo mất kết nối với mã replaced', async () => {
    const bridge = new FakeBridge({ key: KEY, spec: SPEC });
    const a = make(bridge);
    await a.load();
    const codes: (number | undefined)[] = [];
    const errors: (string | undefined)[] = [];
    a.onConnectionChange((e) => {
      codes.push(e.closeCode);
      errors.push(e.error?.code);
    });
    await make(bridge).load();
    expect(codes).toEqual([4409]);
    expect(errors).toEqual(['policy.disconnected']);
  });

  it('C11: dùng được qua kiểu PolicyRuntime; bridge đóng 4401 giữa phiên: sự kiện mang policy.unauthorized', async () => {
    const bridge = new FakeBridge({ key: KEY, spec: SPEC });
    const remote = make(bridge);
    const p: PolicyRuntime = remote;
    await p.load();
    const events: PolicyConnectionEvent[] = [];
    const off = p.onConnectionChange?.((e) => events.push(e));
    expect(off).toBeTypeOf('function');
    bridge.closeAll(4401);
    expect(events).toHaveLength(1);
    expect(events[0]?.connected).toBe(false);
    expect(events[0]?.error?.code).toBe('policy.unauthorized');
    expect(events[0]?.error?.retryable).toBe(false);
    expect(events[0]?.error).not.toBeInstanceOf(Error);
    expect(JSON.stringify(events[0])).not.toContain(KEY);
    const e = await errorOf(p.infer(observation(SPEC, 0)));
    expect(e.code).toBe('policy.unauthorized');
    off?.();
  });
});

describe('mã hoá ảnh', () => {
  it('PNG mặc định: ảnh gửi đi là PNG hợp lệ, giải nén ra đúng điểm ảnh', async () => {
    const { inflateSync } = await import('node:zlib');
    const w = 5;
    const h = 3;
    const data = new Uint8Array(w * h * 3).map((_, i) => (i * 37) & 0xff);
    const png = await encodePng({ width: w, height: h, data });
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const idatLen = new DataView(png.buffer).getUint32(33);
    const raw = inflateSync(png.subarray(41, 41 + idatLen));
    const out = new Uint8Array(w * h * 3);
    for (let y = 0; y < h; y++) {
      expect(raw[y * (w * 3 + 1)]).toBe(1);
      for (let x = 0; x < w * 3; x++) {
        const left = x >= 3 ? (out[y * w * 3 + x - 3] ?? 0) : 0;
        out[y * w * 3 + x] = ((raw[y * (w * 3 + 1) + 1 + x] ?? 0) + left) & 0xff;
      }
    }
    expect(out).toEqual(data);
  });
});
