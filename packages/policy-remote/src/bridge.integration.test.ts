// SPDX-License-Identifier: Apache-2.0
// Client TypeScript ↔ bridge Python thật (policy giả CPU) trên 127.0.0.1: T6.1a, T6.3, T6.4, T6.6.
// Cần Python có các gói của services/policy-bridge (mặc định `.venv` ở gốc repo, hoặc biến BRIDGE_PYTHON);
// không có thì bỏ qua cả nhóm và in lý do.
//
// Vòng rollout trong test mô phỏng đúng ngữ nghĩa C11 mà runtime (WP-504) sẽ cài: một hàng đợi theo tick, cụm mới
// ghi đè từ tick đầu chưa thực thi, xin cụm mới khi hàng đợi còn ≤ `chunk_size_threshold` (0,5) cụm, mất kết nối thì
// xoá hàng đợi và giữ vị trí.
import type { Observation, PolicySpec } from '@faibotic/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PolicyError } from './errors.ts';
import { RemotePolicyRuntime, type RemotePolicyOptions } from './remote-policy-runtime.ts';
import { webSocketFactory, type SocketFactory } from './socket.ts';
import {
  BRIDGE_PYTHON,
  HAVE_BRIDGE_PYTHON as HAVE_PYTHON,
  startPythonBridge as startBridge,
  stopPythonBridge as stop,
  writeKeyFile,
  type PythonBridge as Bridge,
} from './testing/python-bridge.ts';

if (!HAVE_PYTHON)
  console.warn(`bỏ qua test tích hợp bridge: không thấy ${BRIDGE_PYTHON} (đặt BRIDGE_PYTHON)`);

const KEY = `khoa-thu-tich-hop-${'0'.repeat(16)}`;
const W = 640;
const H = 480;

/** Trễ mỗi chiều `oneWayMs` quanh socket thật (đi-về = 2 × oneWayMs). */
function delayed(oneWayMs: number): SocketFactory {
  return (url, h) => {
    const inner = webSocketFactory(url, {
      onOpen: () =>
        setTimeout(() => {
          h.onOpen();
        }, oneWayMs),
      onMessage: (d) =>
        setTimeout(() => {
          h.onMessage(d);
        }, oneWayMs),
      onClose: (c) =>
        setTimeout(() => {
          h.onClose(c);
        }, oneWayMs),
    });
    return {
      send: (d) =>
        setTimeout(() => {
          try {
            inner.send(d);
          } catch {
            // đã đóng
          }
        }, oneWayMs),
      close: (c) => {
        inner.close(c);
      },
    };
  };
}

function frame(seed: number): Uint8Array {
  // Ảnh có nhiễu nhẹ: PNG không nén được quá nhiều, gần ảnh camera thật.
  const d = new Uint8Array(W * H * 3);
  let s = seed >>> 0;
  for (let i = 0; i < d.length; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    d[i] = (((i / 3) % W) / 5 + (s >>> 29)) & 0xff;
  }
  return d;
}

function obs(spec: PolicySpec, tick: number, img: Uint8Array): Observation {
  const state = new Float32Array(spec.stateNames.length).map((_, j) => j * 10 + tick * 0.01);
  return {
    tick,
    tMs: performance.timeOrigin + performance.now(),
    state,
    images: { front: { width: W, height: H, data: img } },
  };
}

type RolloutResult = {
  queueAtTick: number[];
  holdAtMs: number | null;
  executedAfterHold: number;
  requests: number;
};

/** Vòng rollout mô phỏng ở `fps`, chạy `ticks` tick hoặc tới khi `stopAt()` trả true. */
async function rollout(
  policy: RemotePolicyRuntime,
  spec: PolicySpec,
  ticks: number,
  onTick?: (k: number) => void,
): Promise<RolloutResult> {
  const queue = new Map<number, Float32Array>();
  const img = frame(1);
  const res: RolloutResult = { queueAtTick: [], holdAtMs: null, executedAfterHold: 0, requests: 0 };
  let inflight = false;
  let hold = false;
  let k = 0;
  const goHold = (): void => {
    if (hold) return;
    hold = true;
    queue.clear();
    res.holdAtMs = performance.now();
  };
  const off = policy.onConnectionChange((e) => {
    if (!e.connected) goHold();
  });
  const period = 1000 / spec.fps;
  const t0 = performance.now();
  try {
    for (; k < ticks; k++) {
      const target = t0 + k * period;
      const wait = target - performance.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      onTick?.(k);
      let remaining = 0;
      for (const t of queue.keys()) if (t >= k) remaining++;
      res.queueAtTick.push(remaining);
      const a = queue.get(k);
      queue.delete(k);
      if (a !== undefined && hold) res.executedAfterHold++;
      if (!hold && !inflight && remaining / spec.chunkSize <= 0.5) {
        inflight = true;
        res.requests++;
        const tick = k;
        policy
          .infer(obs(spec, tick, img))
          .then((c) => {
            if (hold) return;
            for (let i = 0; i < c.steps; i++) {
              const t = c.tick + i;
              if (t > k) queue.set(t, c.actions.subarray(i * c.actionDim, (i + 1) * c.actionDim));
            }
          })
          .catch((e: unknown) => {
            if (e instanceof PolicyError && e.code === 'policy.disconnected') goHold();
          })
          .finally(() => {
            inflight = false;
          });
      }
    }
  } finally {
    off();
  }
  return res;
}

describe.skipIf(!HAVE_PYTHON)('bridge Python thật', () => {
  let keyFile = '';
  let cleanup = (): void => undefined;
  let bridge: Bridge;

  function client(extra: Partial<RemotePolicyOptions> = {}): RemotePolicyRuntime {
    return new RemotePolicyRuntime({
      url: `ws://127.0.0.1:${bridge.port}/ws`,
      connectSrc: [`ws://127.0.0.1:${bridge.port}`],
      credentials: { key: KEY },
      heartbeatMs: 200,
      staleMs: 1500,
      ...extra,
    });
  }

  beforeAll(async () => {
    const k = writeKeyFile(KEY);
    keyFile = k.file;
    cleanup = k.cleanup;
    bridge = await startBridge(keyFile, [
      '--fake-camera',
      `front=${W}x${H}`,
      '--fake-chunk',
      '50',
      '--fake-delay-ms',
      '30',
    ]);
  }, 30_000);

  afterAll(async () => {
    await stop(bridge);
    cleanup();
  });

  it('T6.1a: client thử nhận cụm đúng kích thước; PNG và raw cho cùng kết quả', async () => {
    const p = client();
    const spec = await p.load();
    expect(spec.chunkSize).toBe(50);
    expect(spec.cameras).toEqual([{ name: 'front', width: W, height: H }]);
    const img = frame(7);
    const c = await p.infer(obs(spec, 12, img));
    expect([c.tick, c.steps, c.actionDim, c.actions.length]).toEqual([12, 50, 6, 300]);
    await p.dispose();
    const r = client({ imageEncoding: 'raw' });
    await r.load();
    const c2 = await r.infer(obs(spec, 12, img));
    expect(c2.actions).toEqual(c.actions);
    await r.dispose();
  }, 30_000);

  it('T6.6: khoá sai bị từ chối; khoá không vào log của bridge', async () => {
    const p = client({ credentials: { key: `${KEY}-sai` } });
    const e = (await p.load().catch((x: unknown) => x)) as PolicyError;
    expect(e).toBeInstanceOf(PolicyError);
    expect(e.code).toBe('policy.unauthorized');
    expect(e.retryable).toBe(false);
    expect(e.detail['reason']).toBe('unauthorized');
    expect(bridge.stderr()).toContain('xác thực thất bại');
    expect(bridge.stderr()).not.toContain(KEY);
    await p.dispose();
  }, 30_000);

  it('T6.3: trễ mạng giả 300 ms đi-về, ảnh 640x480 PNG: hàng đợi ≥ 1 ở mọi tick sau cụm đầu', async () => {
    const p = client({ socketFactory: delayed(150) });
    const spec = await p.load();
    const r = await rollout(p, spec, 6 * spec.fps);
    const first = r.queueAtTick.findIndex((q) => q > 0);
    const after = r.queueAtTick.slice(first);
    console.log(
      `T6.3: cụm đầu ở tick ${String(first)}, hàng đợi nhỏ nhất ${String(Math.min(...after))} bước, ` +
        `${String(r.requests)} lần xin cụm, đi-về lần cuối ${String(Math.round(p.lastRoundTripMs ?? -1))} ms`,
    );
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(spec.fps); // cụm đầu tới trong 1 giây
    expect(Math.min(...after)).toBeGreaterThanOrEqual(1);
    await p.dispose();
  }, 30_000);

  it('T6.4: bridge chết giữa rollout: giữ vị trí trong ≤ 200 ms; nối lại bằng token sau khi bridge chạy lại', async () => {
    const p = client();
    const spec = await p.load();
    let killedAt = 0;
    const r = await rollout(p, spec, 3 * spec.fps, (k) => {
      if (k === spec.fps) {
        killedAt = performance.now();
        bridge.proc.kill('SIGKILL');
      }
    });
    expect(r.holdAtMs).not.toBeNull();
    const dt = (r.holdAtMs ?? 0) - killedAt;
    console.log(`T6.4: giữ vị trí sau ${dt.toFixed(1)} ms kể từ khi bridge chết`);
    expect(dt).toBeLessThanOrEqual(200);
    expect(r.executedAfterHold).toBe(0);
    await stop(bridge, 'SIGKILL');
    // Bridge chạy lại cùng khoá và cổng: token cũ còn hạn, client tự nối lại ở lần infer sau.
    bridge = await startBridge(
      keyFile,
      ['--fake-camera', `front=${W}x${H}`, '--fake-chunk', '50'],
      bridge.port,
    );
    const c = await p.infer(obs(spec, 500, frame(2)));
    expect(c.steps).toBe(50);
    expect(bridge.stderr()).toContain('xác thực bằng token');
    await p.dispose();
  }, 30_000);
});
