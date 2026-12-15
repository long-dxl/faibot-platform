// SPDX-License-Identifier: Apache-2.0
// WP-604 phần nối thật: `RemotePolicyRuntime` làm `PolicyRuntime` cho rollout của runtime (WP-504) trên twin, với
// bridge Python thật (policy giả CPU) trên 127.0.0.1. Runtime dùng như gói bên ngoài; mọi action đi qua lớp an toàn
// của vòng như rollout cục bộ, ở đây chỉ thay policy.
//
// Đồng hồ: twin chạy đồng hồ ảo, còn WebSocket và Python chạy thời gian thật. `Lockstep` khoá hai bên: sau mỗi chu
// kỳ ảo, test chờ mọi việc thật đang dở (infer, reset) xong rồi mới cho đồng hồ ảo đi tiếp, và cụm chỉ được trả cho
// rollout sau `rttMs` theo đồng hồ ảo kể từ lúc xin. Trễ mạng vì vậy là số cố định (T6.3: 300 ms), không phụ thuộc
// máy test, còn bridge thật vẫn xử lý từng quan sát (PNG 640x480, xác thực, giao thức C13).
//
// Cần Python có các gói của services/policy-bridge (`.venv` ở gốc repo hoặc BRIDGE_PYTHON); không có thì bỏ qua.
import type {
  ActionChunk,
  Observation,
  PolicyCameraSpec,
  PolicyConnectionEvent,
  PolicyRuntime,
  PolicySpec,
} from '@faibotic/contracts';
import type { RolloutImageSource, RolloutStats } from '@faibotic/runtime';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RemotePolicyRuntime } from '../src/remote-policy-runtime.ts';
import {
  BRIDGE_PYTHON,
  HAVE_BRIDGE_PYTHON,
  startPythonBridge,
  stopPythonBridge,
  writeKeyFile,
  type PythonBridge,
} from '../src/testing/python-bridge.ts';
import { P, checkGoals, connectTwin, twin, type Twin } from './twin.ts';

if (!HAVE_BRIDGE_PYTHON)
  console.warn(`bỏ qua rollout qua bridge thật: không thấy ${BRIDGE_PYTHON} (đặt BRIDGE_PYTHON)`);

const KEY = `khoa-thu-rollout-twin-${'0'.repeat(16)}`;
const W = 640;
const H = 480;
const BRIDGE_ARGS = ['--fake-camera', `front=${W}x${H}`, '--fake-chunk', '50'];
const SERVOS = 6;

/** Camera giả: mỗi lần một khung RGB8 mới đúng cỡ. */
const fakeCamera: RolloutImageSource = (req) =>
  Promise.resolve(
    Object.fromEntries(
      req.cameras.map((c: PolicyCameraSpec) => {
        const data = new Uint8Array(c.width * c.height * 3);
        data.fill(96 + (req.tick % 64));
        return [c.name, { width: c.width, height: c.height, data }];
      }),
    ),
  );

/** Bọc `RemotePolicyRuntime`, khoá thời gian thật với đồng hồ ảo (xem đầu file). */
class Lockstep implements PolicyRuntime {
  readonly kind = 'remote' as const;
  private readonly real = new Set<Promise<void>>();

  constructor(
    readonly inner: RemotePolicyRuntime,
    private readonly clock: Twin['clock'],
    readonly rttMs: number,
  ) {}

  private track<T>(p: Promise<T>): Promise<T> {
    const done = p.then(
      () => undefined,
      () => undefined,
    );
    this.real.add(done);
    void done.then(() => this.real.delete(done));
    return p;
  }

  /** Chờ mọi việc thật đang dở. */
  async settle(): Promise<void> {
    while (this.real.size > 0) await Promise.all([...this.real]);
  }

  load(signal?: AbortSignal): Promise<PolicySpec> {
    return this.track(this.inner.load(signal));
  }
  spec(): PolicySpec | null {
    return this.inner.spec();
  }
  async infer(o: Observation, signal?: AbortSignal): Promise<ActionChunk> {
    const t0 = this.clock.now();
    const c = await this.track(this.inner.infer(o, signal));
    await this.clock.sleepUntil(t0 + this.rttMs);
    return c;
  }
  reset(): Promise<void> {
    return this.track(this.inner.reset());
  }
  dispose(): Promise<void> {
    return this.inner.dispose();
  }
  onConnectionChange(l: (e: PolicyConnectionEvent) => void): () => void {
    return this.inner.onConnectionChange(l);
  }
}

/** Như `VirtualClock.drive`, nhưng chờ cả việc thật của policy giữa các bước. */
async function driveReal<T>(s: Twin, lock: Lockstep, p: Promise<T>): Promise<T> {
  let done = false;
  const tracked = p.finally(() => {
    done = true;
  });
  tracked.catch(() => undefined);
  for (let i = 0; !done && i < 60_000; i++) {
    await lock.settle();
    await s.clock.runFor(1);
  }
  return tracked;
}

/** Chạy đồng hồ ảo thêm `ms`, mỗi chu kỳ chờ việc thật của policy xong. */
async function run(s: Twin, lock: Lockstep, ms: number): Promise<void> {
  const end = s.clock.now() + ms;
  while (s.clock.now() < end) {
    await s.clock.runUntil(Math.min(end, s.clock.now() + P));
    await lock.settle();
  }
}

function report(
  label: string,
  st: Omit<RolloutStats, 'busyAfterCancel'>,
  goals: ReturnType<typeof checkGoals>,
): void {
  console.info(
    `${label}: tick ${st.tick}, action ${st.actionTicks}, giữ chờ cụm đầu ${st.primingTicks}, cạn ${st.starvedTicks}, ` +
      `hàng đợi nhỏ nhất ${st.minQueue}, cụm ${st.chunks}, lỗi ${st.failures}, ngưỡng xin ${st.lowWaterSteps}, ` +
      `p95 xin cụm ${st.inferP95Ms?.toFixed(1)} ms (ảo); goal ngoài biên ${goals.out}, bước vượt ${goals.over}, ` +
      `bước lớn nhất ${goals.maxStep}`,
  );
}

const fault = (s: Twin) => s.events['runtime.state'].find((e) => e.payload.state === 'fault');

describe.skipIf(!HAVE_BRIDGE_PYTHON)('rollout trên twin qua bridge Python thật (WP-604)', () => {
  let key: ReturnType<typeof writeKeyFile>;
  let bridge: PythonBridge;

  beforeAll(async () => {
    key = writeKeyFile(KEY);
    bridge = await startPythonBridge(key.file, BRIDGE_ARGS);
  }, 30_000);

  afterAll(async () => {
    await stopPythonBridge(bridge);
    key.cleanup();
  });

  async function start(seed: number, rttMs: number) {
    const s = twin(seed);
    const inner = new RemotePolicyRuntime({
      url: `ws://127.0.0.1:${bridge.port}/ws`,
      connectSrc: [`ws://127.0.0.1:${bridge.port}`],
      credentials: { key: KEY },
      heartbeatMs: 200,
      staleMs: 1500,
    });
    const lock = new Lockstep(inner, s.clock, rttMs);
    await lock.load();
    await connectTwin(s);
    await driveReal(s, lock, s.rt.startPolicyRollout({ policy: lock, images: fakeCamera }));
    expect(await s.rt.getState()).toBe('rollout');
    return { s, lock };
  }

  async function finish(s: Twin, lock: Lockstep): Promise<void> {
    if ((await s.rt.getState()) === 'rollout') await driveReal(s, lock, s.rt.stop());
    await lock.dispose();
  }

  /** Giết bridge giữa hai tick; chờ (thời gian thật) tới khi client báo mất kết nối. Trả mốc ảo lúc mất. */
  async function killBridge(s: Twin, lock: Lockstep): Promise<number> {
    let tDrop = -1;
    const lost = new Promise<void>((resolve) => {
      const off = lock.onConnectionChange((e) => {
        if (!e.connected) {
          tDrop = s.clock.now();
          off();
          resolve();
        }
      });
    });
    bridge.proc.kill('SIGKILL');
    await lost;
    await stopPythonBridge(bridge, 'SIGKILL');
    return tDrop;
  }

  /** T5.2 qua bridge: không fault, 0 lỗi, hàng đợi ≥ 1 mọi tick, 0 goal ngoài biên, bước ≤ giới hạn. */
  async function expectT52(s: Twin, ms: number, label: string): Promise<void> {
    const st = (await s.rt.getRollout())!;
    const goals = checkGoals(s);
    report(label, st, goals);
    expect(s.events['runtime.state'].map((e) => e.payload.state)).not.toContain('fault');
    expect(st.phase).toBe('running');
    expect(st.failures).toBe(0);
    expect(st.starvedTicks).toBe(0);
    expect(st.minQueue).toBeGreaterThanOrEqual(1);
    expect(st.actionTicks + st.primingTicks).toBeGreaterThanOrEqual(
      Math.floor((ms * 30) / 1000) - 2,
    );
    expect(s.goals.length).toBeGreaterThan(0);
    expect(goals.out).toBe(0);
    expect(goals.over).toBe(0);
  }

  it('T5.2.bridge 5 phút ảo, trễ đi-về 60 ms: 0 lệnh vượt biên, hàng đợi ≥ 1 mọi tick', async () => {
    const { s, lock } = await start(21, 60);
    const ms = 5 * 60_000;
    await run(s, lock, ms);
    await expectT52(s, ms, 'T5.2 qua bridge');
    expect(lock.inner.connected).toBe(true);
    await finish(s, lock);
    expect(await s.rt.getState()).toBe('idle');
  }, 600_000);

  it('T6.3 (runtime) trễ mạng giả 300 ms đi-về, ảnh 640x480 PNG: hàng đợi ≥ 1 mọi tick, 0 goal ngoài biên', async () => {
    const { s, lock } = await start(22, 300);
    const ms = 60_000;
    await run(s, lock, ms);
    await expectT52(s, ms, 'T6.3 runtime, trễ 300 ms');
    expect((await s.rt.getRollout())!.lowWaterSteps).toBeGreaterThanOrEqual(Math.ceil(300 / P) + 1);
    await finish(s, lock);
  }, 300_000);

  it('T6.4 (runtime) bridge chết giữa rollout: hàng đợi cạn → fault policy.disconnected, không lệnh ngoài hàng đợi đã nhận; nối lại không tự chạy tiếp', async () => {
    const { s, lock } = await start(23, 60);
    await run(s, lock, 5_000);
    const before = (await s.rt.getRollout())!;
    expect(before.phase).toBe('running');
    const tDrop = await killBridge(s, lock);
    await run(s, lock, 3_000);
    expect(await s.rt.getState()).toBe('fault');
    const f = fault(s)!;
    expect(f.payload.error?.code).toBe('policy.disconnected');
    const after = s.goals.filter((g) => g.t > tDrop);
    const lastGoal = s.goals.at(-1)!.t;
    const goalsAtFault = s.goals.length;
    console.info(
      `T6.4 runtime: hàng đợi lúc mất ${before.queue} bước; fault sau ${(f.t - tDrop).toFixed(1)} ms; ` +
        `lần ghi goal sau khi mất ${after.length / SERVOS}; goal cuối sau ${(lastGoal - tDrop).toFixed(1)} ms (ảo)`,
    );
    // Trần lỏng: không quá số bước đã nhận cộng một tick (ca chặt ≤ 200 ms ở test T6.4 đầy đủ).
    expect(after.length / SERVOS).toBeLessThanOrEqual(before.queue + 1);
    expect(checkGoals(s).out).toBe(0);
    expect(checkGoals(s).over).toBe(0);

    // Bridge chạy lại cùng khoá và cổng: runtime vẫn fault, không có lệnh mới, client không tự nối lại.
    bridge = await startPythonBridge(key.file, BRIDGE_ARGS, bridge.port);
    await run(s, lock, 3_000);
    expect(await s.rt.getState()).toBe('fault');
    expect(s.goals.length).toBe(goalsAtFault);
    expect(lock.inner.connected).toBe(false);
    expect(bridge.stderr()).not.toContain('xác thực bằng token');

    // Chạy lại có chủ đích: reset, mở lượt mới (giữ vị trí chờ cụm đầu), client nối lại bằng token.
    await driveReal(s, lock, s.rt.reset());
    await driveReal(s, lock, s.rt.startPolicyRollout({ policy: lock, images: fakeCamera }));
    await run(s, lock, 3_000);
    const st = (await s.rt.getRollout())!;
    expect(st.phase).toBe('running');
    expect(st.primingTicks).toBeGreaterThan(0);
    expect(st.failures).toBe(0);
    expect(lock.inner.connected).toBe(true);
    expect(bridge.stderr()).toContain('xác thực bằng token');
    expect(checkGoals(s).out).toBe(0);
    expect(checkGoals(s).over).toBe(0);
    await finish(s, lock);
  }, 120_000);

  // Runtime nghe C11 `onConnectionChange`: nhận `connected: false` thì bỏ hàng đợi và vào fault ngay.
  it('T6.4 đầy đủ: mất bridge thì fault và goal cuối ≤ 200 ms; bridge chạy lại ngay thì không tự chạy tiếp', async () => {
    const { s, lock } = await start(24, 60);
    await run(s, lock, 5_000);
    const tDrop = await killBridge(s, lock);
    bridge = await startPythonBridge(key.file, BRIDGE_ARGS, bridge.port);
    await run(s, lock, 3_000);
    const f = fault(s);
    const lastGoal = s.goals.at(-1)!.t;
    console.info(
      `T6.4 đầy đủ: fault ${f ? `sau ${(f.t - tDrop).toFixed(1)} ms` : 'không có'}; ` +
        `goal cuối sau ${(lastGoal - tDrop).toFixed(1)} ms (ảo); trạng thái ${await s.rt.getState()}`,
    );
    expect(f?.payload.error?.code).toBe('policy.disconnected');
    expect(f!.t - tDrop).toBeLessThanOrEqual(200);
    expect(lastGoal - tDrop).toBeLessThanOrEqual(200);
    // Bridge đã chạy lại: runtime vẫn fault, không có goal mới, client không tự nối lại.
    const goalsAtCheck = s.goals.length;
    await run(s, lock, 2_000);
    expect(await s.rt.getState()).toBe('fault');
    expect(s.goals.length).toBe(goalsAtCheck);
    expect(lock.inner.connected).toBe(false);
    expect(checkGoals(s).out).toBe(0);
    await finish(s, lock);
  }, 120_000);
});
