// SPDX-License-Identifier: Apache-2.0
// Hạn RPC theo phương thức: model ACT lớn nạp chậm hơn 5 s trên máy không GPU vẫn nạp xong; nạp quá hạn mới báo
// đúng mã (`policy.timeout` có huỷ, hoặc `runtime.rpc_timeout` khi chính control.worker treo); lệnh điều khiển
// (teleop, dừng khẩn, motion) giữ hạn 5 s. Đi qua đúng client của Studio (`createControlClient`) và bản giả.
import type { PolicySpec } from '@faibotic/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serveControl } from './control-host.ts';
import { createControlClient } from './control-rpc.ts';
import {
  CONTROL_RPC_OPTIONS,
  LOAD_POLICY_RPC_TIMEOUT_MS,
  POLICY_OPEN_TIMEOUT_MS,
} from './control-timeouts.ts';
import type { Endpoint } from './endpoint.ts';
import { FakeRuntime } from './fake-runtime.ts';
import { DEFAULT_RPC_TIMEOUT_MS } from './rpc-client.ts';
import { serveRpc } from './rpc-host.ts';
import type { ControlMethods } from './session.ts';

/** Cặp đầu kênh trong cùng tiến trình, giao thư bằng microtask (không phụ thuộc hẹn giờ giả). */
function pair(): [Endpoint, Endpoint] {
  type L = (e: MessageEvent) => void;
  const make = () => ({ ls: new Set<L>(), peer: null as null | { ls: Set<L> } });
  const a = make();
  const b = make();
  a.peer = b;
  b.peer = a;
  const ep = (side: ReturnType<typeof make>): Endpoint => ({
    postMessage(message) {
      const data: unknown = structuredClone(message);
      queueMicrotask(() => {
        for (const l of side.peer?.ls ?? []) l({ data } as MessageEvent);
      });
    },
    addEventListener: (_t, l) => side.ls.add(l),
    removeEventListener: (_t, l) => side.ls.delete(l),
  });
  return [ep(a), ep(b)];
}

/** Đồng hồ của bản giả chạy trên hẹn giờ (giả) của vitest. */
const timers = {
  now: () => Date.now(),
  every(ms: number, fn: () => void): () => void {
    const id = setInterval(fn, ms);
    return () => clearInterval(id);
  },
  after(ms: number, fn: () => void): void {
    setTimeout(fn, ms);
  },
};

const NAMES = ['shoulder_pan', 'gripper'].map((m) => `${m}.pos`);
const SPEC: PolicySpec = {
  policyType: 'act',
  stateNames: NAMES,
  actionNames: NAMES,
  cameras: [],
  chunkSize: 20,
  nActionSteps: 20,
  fps: 30,
  needsTask: false,
};
const REQ = { repo: 'lab/act-so101', revision: 'a'.repeat(40) };

/** Studio ↔ control.worker bản giả; đọc chữ ký (phần nạp model) mất `loadMs`, `null` là không bao giờ xong. */
function rig(loadMs: number | null) {
  const [main, worker] = pair();
  const readSpec = () =>
    new Promise<PolicySpec>((resolve) => {
      if (loadMs !== null) setTimeout(() => resolve(SPEC), loadMs);
    });
  serveControl(worker, ({ emit }) => new FakeRuntime(emit, timers, { timers }, readSpec));
  const client = createControlClient(main);
  return { client };
}

/** Kết quả của promise khi đã xong, `'pending'` khi chưa. */
function track<T>(p: Promise<T>) {
  let out: { ok: true; value: T } | { ok: false; error: unknown } | 'pending' = 'pending';
  p.then(
    (value) => (out = { ok: true, value }),
    (error: unknown) => (out = { ok: false, error }),
  );
  return () => out;
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('loadPolicy: hạn riêng, dài hơn lệnh điều khiển (model ACT lớn trên máy không GPU)', () => {
  it('hằng: hạn RPC dài hơn hạn nạp bên trong, cả hai hữu hạn và lớn hơn hạn mặc định', () => {
    expect(POLICY_OPEN_TIMEOUT_MS).toBe(120_000);
    expect(LOAD_POLICY_RPC_TIMEOUT_MS).toBeGreaterThan(POLICY_OPEN_TIMEOUT_MS);
    expect(Number.isFinite(LOAD_POLICY_RPC_TIMEOUT_MS)).toBe(true);
    expect(POLICY_OPEN_TIMEOUT_MS).toBeGreaterThan(DEFAULT_RPC_TIMEOUT_MS);
  });

  it('nạp mất 8 s (quá 5 s cũ, dưới hạn mới) vẫn xong, phase ready', async () => {
    const { client } = rig(8_000);
    await vi.advanceTimersByTimeAsync(0);
    const got = track(client.call('loadPolicy', REQ));
    await vi.advanceTimersByTimeAsync(DEFAULT_RPC_TIMEOUT_MS + 500);
    expect(got()).toBe('pending');
    await vi.advanceTimersByTimeAsync(5_000);
    const r = got();
    expect(r).toMatchObject({ ok: true, value: { phase: 'ready', repo: REQ.repo } });
    client.dispose();
  });

  it('nạp mất 100 s (sát hạn) vẫn xong', async () => {
    const { client } = rig(100_000);
    await vi.advanceTimersByTimeAsync(0);
    const got = track(client.call('loadPolicy', REQ));
    await vi.advanceTimersByTimeAsync(101_000);
    expect(got()).toMatchObject({ ok: true, value: { phase: 'ready' } });
    client.dispose();
  });

  it('nạp quá hạn: policy.timeout kèm cmd open và hạn, policy chuyển failed; không phải rpc_timeout', async () => {
    const { client } = rig(null);
    await vi.advanceTimersByTimeAsync(0);
    const got = track(client.call('loadPolicy', REQ));
    await vi.advanceTimersByTimeAsync(POLICY_OPEN_TIMEOUT_MS - 1_000);
    expect(got()).toBe('pending');
    await vi.advanceTimersByTimeAsync(2_000);
    const r = got();
    expect(r).toMatchObject({
      ok: false,
      error: {
        code: 'policy.timeout',
        detail: { cmd: 'open', timeoutMs: POLICY_OPEN_TIMEOUT_MS },
      },
    });
    const st = track(client.call('getPolicy', undefined));
    await vi.advanceTimersByTimeAsync(0);
    expect(st()).toMatchObject({ ok: true, value: { phase: 'failed' } });
    client.dispose();
  });

  it('huỷ được khi đang nạp: unloadPolicy trả policy.aborted ngay, không chờ hết hạn', async () => {
    const { client } = rig(null);
    await vi.advanceTimersByTimeAsync(0);
    const got = track(client.call('loadPolicy', REQ));
    await vi.advanceTimersByTimeAsync(10_000);
    const un = track(client.call('unloadPolicy', undefined));
    await vi.advanceTimersByTimeAsync(0);
    expect(un()).toMatchObject({ ok: true });
    expect(got()).toMatchObject({ ok: false, error: { code: 'policy.aborted' } });
    client.dispose();
  });

  it('đóng client khi đang nạp: lời gọi bị từ chối ngay (không treo)', async () => {
    const { client } = rig(null);
    await vi.advanceTimersByTimeAsync(0);
    const got = track(client.call('loadPolicy', REQ));
    await vi.advanceTimersByTimeAsync(1_000);
    client.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(got()).toMatchObject({ ok: false, error: { code: 'runtime.worker_failed' } });
  });

  it('control.worker treo: loadPolicy hết hạn RPC riêng với runtime.rpc_timeout kèm method và hạn', async () => {
    const [main, worker] = pair();
    serveRpc<ControlMethods, Record<string, never>>(worker, {
      loadPolicy: () => new Promise(() => undefined),
    } as never);
    const client = createControlClient(main);
    const got = track(client.call('loadPolicy', REQ));
    await vi.advanceTimersByTimeAsync(LOAD_POLICY_RPC_TIMEOUT_MS - 1);
    expect(got()).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(got()).toMatchObject({
      ok: false,
      error: {
        code: 'runtime.rpc_timeout',
        retryable: true,
        detail: { method: 'loadPolicy', timeoutMs: LOAD_POLICY_RPC_TIMEOUT_MS },
      },
    });
    client.dispose();
  });
});

describe('lệnh điều khiển giữ hạn 5 s', () => {
  const CONTROL = [
    'startTeleop',
    'stop',
    'estop',
    'setTorque',
    'setMotionCommand',
    'homeLift',
    'startRollout',
    'unloadPolicy',
    'getState',
  ] as const satisfies readonly (keyof ControlMethods)[];

  it('chỉ loadPolicy có hạn riêng', () => {
    expect(Object.keys(CONTROL_RPC_OPTIONS.methodTimeoutMs ?? {})).toEqual(['loadPolicy']);
    expect(CONTROL_RPC_OPTIONS.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS).toBe(5_000);
  });

  it.each(CONTROL)('%s treo thì hết giờ đúng 5 s', async (method) => {
    const [main, worker] = pair();
    serveRpc<ControlMethods, Record<string, never>>(worker, {
      [method]: () => new Promise(() => undefined),
    } as never);
    const client = createControlClient(main);
    // Chỉ cần hạn chờ: tham số không tới handler thật (handler treo).
    const got = track(client.call(method as 'getState', undefined));
    await vi.advanceTimersByTimeAsync(DEFAULT_RPC_TIMEOUT_MS - 1);
    expect(got()).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(got()).toMatchObject({
      ok: false,
      error: { code: 'runtime.rpc_timeout', detail: { method, timeoutMs: 5_000 } },
    });
    client.dispose();
  });
});
