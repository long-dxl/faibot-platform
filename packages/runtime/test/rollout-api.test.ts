// SPDX-License-Identifier: Apache-2.0
// C5 rollout (`RuntimeRolloutApi`, PLAN 3.12 mục 1–2) trên tay giả: nạp policy qua opener của cổng policy (pha,
// lỗi, gỡ, cổng mới), `startRollout({ task })` qua cổng camera, sự kiện `runtime.policy`/`runtime.rollout`, mất
// kết nối giữa lúc hàng đợi còn đầy thì `fault` trong 1 tick, dừng khẩn lúc đang nạp không chờ policy, yêu cầu
// bị từ chối không chạm thiết bị, trần cỡ ảnh.
import type {
  ActionChunk,
  ImageRgb8,
  Observation,
  PolicyConnectionEvent,
  PolicyRuntime,
  PolicySpec,
  RuntimeRolloutEvents,
} from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import { Runtime, VirtualClock } from '../src/index.ts';
import {
  MAX_IMAGE_BYTES,
  ROLLOUT_EVENT_HZ,
  type PolicyOpener,
  type RolloutImageSource,
} from '../src/rollout/index.ts';
import { MOTORS, connectArm, harness } from './fakes.ts';

const NAMES = MOTORS.map((m) => `${m}.pos`);
const P = 1000 / 30;
const REPO = 'lab/act-so101';
const SHA = 'a'.repeat(40);
const SELF_TEST = { p95Ms: 40, warmupMs: 900, runs: 20, thresholdMs: 100 };

function makeSpec(o: Partial<PolicySpec> = {}): PolicySpec {
  return {
    policyType: 'act',
    stateNames: NAMES,
    actionNames: NAMES,
    cameras: [],
    chunkSize: 30,
    nActionSteps: 30,
    fps: 30,
    needsTask: false,
    ...o,
  };
}

const coded = (code: string, message = code) => Object.assign(new Error(message), { code });

/** Policy theo kịch bản: nạp có thể chặn hoặc lỗi; báo pha như cổng policy; có `onConnectionChange`. */
class GatedPolicy implements PolicyRuntime {
  readonly kind = 'onnx-web' as const;
  readonly calls: Observation[] = [];
  readonly signals: (AbortSignal | undefined)[] = [];
  inferHang = false;
  disposed = 0;
  resets = 0;
  loadGate: Promise<void> | null = null;
  loadError: Error | null = null;
  private loaded = false;
  private readonly conn = new Set<(e: PolicyConnectionEvent) => void>();
  constructor(
    private readonly clock: VirtualClock,
    private readonly s: PolicySpec,
    private readonly onPhase: (p: 'session' | 'warmup' | 'self_test') => void = () => undefined,
  ) {}
  async load(): Promise<PolicySpec> {
    this.onPhase('session');
    if (this.loadGate) await this.loadGate;
    this.onPhase('warmup');
    this.onPhase('self_test');
    if (this.loadError) throw this.loadError;
    this.loaded = true;
    return this.s;
  }
  spec(): PolicySpec | null {
    return this.loaded ? this.s : null;
  }
  async infer(obs: Observation, signal?: AbortSignal): Promise<ActionChunk> {
    this.calls.push(obs);
    this.signals.push(signal);
    if (this.inferHang) {
      // Treo tới khi bị huỷ, như policy.worker đang chạy ORT.
      await new Promise((_, reject) =>
        signal?.addEventListener('abort', () => reject(coded('policy.aborted'))),
      );
    }
    await this.clock.sleepUntil(this.clock.now() + 20);
    const dim = this.s.actionNames.length;
    const actions = new Float32Array(this.s.chunkSize * dim);
    for (let i = 0; i < this.s.chunkSize; i++)
      for (let j = 0; j < dim; j++) actions[i * dim + j] = obs.state[j] ?? 0;
    return { tick: obs.tick, steps: this.s.chunkSize, actionDim: dim, actions, inferenceMs: 20 };
  }
  reset(): Promise<void> {
    this.resets++;
    return Promise.resolve();
  }
  dispose(): Promise<void> {
    this.disposed++;
    return Promise.resolve();
  }
  onConnectionChange(l: (e: PolicyConnectionEvent) => void): () => void {
    this.conn.add(l);
    return () => this.conn.delete(l);
  }
  drop(e: PolicyConnectionEvent): void {
    for (const l of this.conn) l(e);
  }
  get listeners(): number {
    return this.conn.size;
  }
}

function openerFor(clock: VirtualClock, spec: PolicySpec, tune?: (p: GatedPolicy) => void) {
  const made: GatedPolicy[] = [];
  let released = 0;
  const opener: PolicyOpener = (_req, onPhase) => {
    const p = new GatedPolicy(clock, spec, onPhase);
    tune?.(p);
    made.push(p);
    return { policy: p, selfTest: () => SELF_TEST, release: () => void released++ };
  };
  return { opener, made, released: () => released };
}

/**
 * Camera giả: mỗi lần một ảnh mới đúng cỡ. `fail`: lỗi trả về (giả camera chưa `streaming` hay mất giữa chừng),
 * `hang`: không bao giờ trả lời; `failedAt`: mốc các lần trả lỗi hoặc treo.
 */
function fakeCamera(clock: VirtualClock) {
  const cam = {
    calls: 0,
    fail: false as boolean | Error,
    hang: false,
    failedAt: [] as number[],
    images: ((req) => {
      cam.calls++;
      if (cam.hang) {
        cam.failedAt.push(clock.now());
        return new Promise((_, reject) =>
          req.signal.addEventListener('abort', () => reject(coded('policy.aborted'))),
        );
      }
      if (cam.fail !== false) {
        cam.failedAt.push(clock.now());
        return Promise.reject(cam.fail === true ? coded('camera.disconnected') : cam.fail);
      }
      const out: Record<string, ImageRgb8> = {};
      for (const c of req.cameras)
        out[c.name] = {
          width: c.width,
          height: c.height,
          data: new Uint8Array(c.width * c.height * 3),
        };
      return Promise.resolve(out);
    }) as RolloutImageSource,
  };
  return cam;
}

type RolloutLog = {
  [K in keyof RuntimeRolloutEvents]: { t: number; payload: RuntimeRolloutEvents[K] }[];
};

async function setup(
  o: { spec?: PolicySpec; tune?: (p: GatedPolicy) => void; camera?: boolean } = {},
) {
  const clock = new VirtualClock();
  const base = harness(clock);
  const log: RolloutLog = { 'runtime.policy': [], 'runtime.rollout': [] };
  const op = openerFor(clock, o.spec ?? makeSpec(), o.tune);
  const cam = fakeCamera(clock);
  const rt = new Runtime({
    ...base.deps,
    emitRollout: (e, payload) =>
      (log[e] as { t: number; payload: unknown }[]).push({ t: clock.now(), payload }),
    policyOpener: op.opener,
    ...(o.camera === false ? {} : { cameraImages: cam.images }),
  });
  await connectArm(clock, rt, base, 'follower');
  const load = (revision = SHA, repo = REPO) => clock.drive(rt.loadPolicy({ repo, revision }));
  return { clock, rt, log, op, cam, load, ...base };
}

const faultOf = (events: { t: number; payload: { state: string; error?: { code: string } } }[]) =>
  events.find((e) => e.payload.state === 'fault');

describe('C5 rollout: loadPolicy / unloadPolicy / getPolicy', () => {
  it('revision không phải commit 40 hex, repo sai dạng: runtime.invalid_argument, không dựng policy', async () => {
    const s = await setup();
    for (const rev of ['main', 'A'.repeat(40), 'a'.repeat(39), 'v1.0']) {
      await expect(s.load(rev)).rejects.toMatchObject({ code: 'runtime.invalid_argument' });
    }
    await expect(s.load(SHA, 'không-có-gạch')).rejects.toMatchObject({
      code: 'runtime.invalid_argument',
    });
    expect(s.op.made).toHaveLength(0);
    expect((await s.rt.getPolicy()).phase).toBe('empty');
  });

  it('nạp: phát pha session → warmup → self_test → ready kèm chữ ký và tự đo; nạp lại cùng commit trả trạng thái cũ', async () => {
    const s = await setup();
    const st = await s.load();
    expect(st).toMatchObject({ phase: 'ready', repo: REPO, revision: SHA, selfTest: SELF_TEST });
    expect(st.spec?.fps).toBe(30);
    expect(s.log['runtime.policy'].map((e) => e.payload.phase)).toEqual([
      'session',
      'warmup',
      'self_test',
      'ready',
    ]);
    expect(await s.load()).toBe(st);
    expect(s.op.made).toHaveLength(1);
    await expect(s.load('b'.repeat(40))).rejects.toMatchObject({ code: 'policy.busy' });
    expect(s.follower.configures).toBe(0);
  });

  it('nạp lỗi (not_cached): pha failed kèm lỗi, bộ chuyển được gỡ mà cổng còn dùng lại được', async () => {
    let first = true;
    const s = await setup({
      tune: (p) => {
        if (first)
          p.loadError = Object.assign(coded('policy.load_failed'), {
            detail: { reason: 'not_cached' },
          });
        first = false;
      },
    });
    await expect(s.load()).rejects.toMatchObject({ code: 'policy.load_failed' });
    const st = await s.rt.getPolicy();
    expect(st).toMatchObject({ phase: 'failed', repo: REPO, revision: SHA });
    expect(st.error).toMatchObject({
      code: 'policy.load_failed',
      detail: { reason: 'not_cached' },
    });
    expect(s.op.released()).toBe(1);
    expect(s.op.made[0]!.disposed).toBe(0);
    expect((await s.load()).phase).toBe('ready');
  });

  it('chưa có cổng policy: policy.not_loaded; unload gỡ cổng, cần cổng mới trước lần nạp sau', async () => {
    const s = await setup();
    await s.load();
    await s.clock.drive(s.rt.unloadPolicy());
    expect(s.op.made[0]!.disposed).toBe(1);
    expect(await s.rt.getPolicy()).toMatchObject({ phase: 'empty', repo: null, revision: null });
    await expect(s.load()).rejects.toMatchObject({ code: 'policy.not_loaded' });
    await s.clock.drive(s.rt.unloadPolicy()); // gọi thừa không lỗi
    s.rt.attachPolicy(s.op.opener);
    expect((await s.load()).phase).toBe('ready');
  });

  it('unload lúc đang nạp: huỷ lần nạp, về empty', async () => {
    let open: () => void = () => undefined;
    const s = await setup({
      tune: (p) => {
        p.loadGate = new Promise((r) => (open = r));
      },
    });
    const loading = s.rt.loadPolicy({ repo: REPO, revision: SHA });
    loading.catch(() => undefined);
    await s.clock.runFor(10);
    expect((await s.rt.getPolicy()).phase).toBe('session');
    await expect(s.load()).rejects.toMatchObject({ code: 'policy.busy' });
    await s.clock.drive(s.rt.unloadPolicy());
    open();
    await expect(loading).rejects.toMatchObject({ code: 'policy.aborted' });
    expect((await s.rt.getPolicy()).phase).toBe('empty');
  });

  it('dừng khẩn lúc đang nạp: estop không chờ policy, vào estopped; lần nạp xong sau đó không chạm thiết bị', async () => {
    let open: () => void = () => undefined;
    const s = await setup({
      tune: (p) => {
        p.loadGate = new Promise((r) => (open = r));
      },
    });
    await s.clock.drive(s.rt.setTorque({ role: 'follower', on: true }));
    const loading = s.rt.loadPolicy({ repo: REPO, revision: SHA });
    await s.clock.runFor(10);
    const t0 = s.clock.now();
    await s.clock.drive(s.rt.estop(), 1_000);
    expect(s.clock.now() - t0).toBeLessThanOrEqual(400);
    expect(await s.rt.getState()).toBe('estopped');
    expect(s.follower.torque).toBe(false);
    const sent = s.follower.sent.length;
    open();
    expect((await loading).phase).toBe('ready');
    expect(s.follower.sent.length).toBe(sent);
    // Chưa reset thì không vào rollout.
    await expect(s.clock.drive(s.rt.startRollout({}))).rejects.toMatchObject({
      code: 'runtime.invalid_state',
    });
  });

  it('model khai ảnh vượt trần: nạp lỗi policy.unsupported_model (image_too_large)', async () => {
    const s = await setup({
      spec: makeSpec({ cameras: [{ name: 'front', width: 4000, height: 3000 }] }),
    });
    await expect(s.load()).rejects.toMatchObject({
      code: 'policy.unsupported_model',
      error: { detail: { reason: 'image_too_large', maxBytes: MAX_IMAGE_BYTES } },
    });
    expect((await s.rt.getPolicy()).phase).toBe('failed');
  });
});

describe('C5 rollout: startRollout / getRollout / sự kiện', () => {
  it('chưa nạp: policy.not_loaded; cần task mà thiếu: invalid_argument; không chạm thiết bị', async () => {
    const s = await setup({ spec: makeSpec({ needsTask: true }) });
    await expect(s.clock.drive(s.rt.startRollout({}))).rejects.toMatchObject({
      code: 'policy.not_loaded',
    });
    await s.load();
    await expect(s.clock.drive(s.rt.startRollout({}))).rejects.toMatchObject({
      code: 'runtime.invalid_argument',
    });
    expect(s.follower.configures).toBe(0);
    expect(s.follower.sent).toHaveLength(0);
    const st = await s.clock.drive(s.rt.startRollout({ task: 'gắp khối' }));
    expect(st.phase).toBe('priming');
    await s.clock.runFor(300);
    expect(s.op.made[0]!.calls[0]?.task).toBe('gắp khối');
  });

  it('policy cần camera: chưa có cổng camera hoặc camera chưa streaming thì camera.disconnected, không chạm thiết bị', async () => {
    const spec = makeSpec({ cameras: [{ name: 'front', width: 8, height: 6 }] });
    const a = await setup({ spec, camera: false });
    await a.load();
    await expect(a.clock.drive(a.rt.startRollout({}))).rejects.toMatchObject({
      code: 'camera.disconnected',
    });
    const b = await setup({ spec });
    await b.load();
    b.cam.fail = true;
    await expect(b.clock.drive(b.rt.startRollout({}))).rejects.toMatchObject({
      code: 'camera.disconnected',
    });
    expect(b.follower.configures).toBe(0);
    expect(await b.rt.getState()).toBe('idle');
    b.cam.fail = false;
    await b.clock.drive(b.rt.startRollout({}));
    await b.clock.runFor(1_000);
    expect((await b.rt.getRollout())!.phase).toBe('running');
    expect(b.op.made[0]!.calls[0]!.images['front']?.width).toBe(8);
  });

  it('chỉ từ idle; đang rollout thì loadPolicy invalid_state, unloadPolicy runtime.busy', async () => {
    const s = await setup();
    await s.load();
    await s.clock.drive(s.rt.startRollout({}));
    await expect(s.clock.drive(s.rt.startRollout({}))).rejects.toMatchObject({
      code: 'runtime.invalid_state',
    });
    await expect(s.load()).rejects.toMatchObject({ code: 'runtime.invalid_state' });
    await expect(s.clock.drive(s.rt.unloadPolicy())).rejects.toMatchObject({
      code: 'runtime.busy',
    });
  });

  it('runtime.rollout: khi pha đổi, ≤ 2 Hz lúc chạy, một sự kiện cuối khi đóng; getRollout có t', async () => {
    const s = await setup();
    await s.load();
    await s.clock.drive(s.rt.startRollout({}));
    await s.clock.runFor(5_000);
    await s.clock.drive(s.rt.stop());
    const ev = s.log['runtime.rollout'];
    const phases = ev.map((e) => e.payload.phase);
    expect(phases[0]).toBe('priming');
    expect(phases).toContain('running');
    expect(phases.at(-1)).toBe('closed');
    expect(phases.filter((p) => p === 'closed')).toHaveLength(1);
    const running = ev.filter((e) => e.payload.phase === 'running');
    for (let i = 1; i < running.length; i++)
      expect(running[i]!.t - running[i - 1]!.t).toBeGreaterThanOrEqual(
        1000 / ROLLOUT_EVENT_HZ - 1e-9,
      );
    expect(running.length).toBeLessThanOrEqual(5 * ROLLOUT_EVENT_HZ + 1);
    const st = (await s.rt.getRollout())!;
    expect(st.phase).toBe('closed');
    expect(st.t).toBeGreaterThan(s.clock.timeOrigin);
    expect('spec' in st).toBe(false);
  });

  for (const code of ['policy.disconnected', 'policy.unauthorized'] as const) {
    it(`mất kết nối (${code}) khi hàng đợi còn đầy: fault đúng mã trong 1 tick, không chạy nốt hàng đợi`, async () => {
      const s = await setup({ spec: makeSpec({ chunkSize: 100, nActionSteps: 100 }) });
      await s.load();
      await s.clock.drive(s.rt.startRollout({}));
      await s.clock.runFor(1_000);
      const p = s.op.made[0]!;
      expect((await s.rt.getRollout())!.queue).toBeGreaterThan(20);
      const t0 = s.clock.now();
      p.drop({ connected: false, error: { code, message: code } });
      await s.clock.runFor(200);
      const f = faultOf(s.events['runtime.state']);
      expect(f?.payload.error?.code).toBe(code);
      expect(f!.t - t0).toBeLessThanOrEqual(P + 1);
      expect(p.listeners).toBe(0);
      expect((await s.rt.getRollout())!.phase).toBe('closed');
    });
  }

  it('mất kết nối không kèm lỗi rồi nối lại ngay: vẫn fault policy.disconnected ≤ 200 ms, không lệnh nào sau tick kế', async () => {
    const s = await setup({ spec: makeSpec({ chunkSize: 100, nActionSteps: 100 }) });
    await s.load();
    await s.clock.drive(s.rt.startRollout({}));
    await s.clock.runFor(1_000);
    const p = s.op.made[0]!;
    const t0 = s.clock.now();
    p.drop({ connected: false });
    // Hàng đợi bị bỏ ngay lúc nhận sự kiện, trước tick kế.
    expect((await s.rt.getRollout())!.queue).toBe(0);
    p.drop({ connected: true });
    await s.clock.runFor(3_000);
    const f = faultOf(s.events['runtime.state']);
    expect(f?.payload.error?.code).toBe('policy.disconnected');
    expect(f!.t - t0).toBeLessThanOrEqual(200);
    // Không lệnh nào tới follower sau lúc mất kết nối: không chạy nốt hàng đợi, không tự chạy tiếp khi nối lại.
    expect(s.follower.sent.filter((r) => r.t > t0)).toHaveLength(0);
    expect(await s.rt.getState()).toBe('fault');
    expect((await s.rt.getRollout())!.phase).toBe('closed');
  });

  it('mất kết nối lúc đang xin cụm: lần xin bị huỷ, policy.infer nhận tín hiệu huỷ, không cụm nào vào hàng đợi', async () => {
    const s = await setup({ spec: makeSpec({ chunkSize: 30, nActionSteps: 30 }) });
    await s.load();
    await s.clock.drive(s.rt.startRollout({}));
    await s.clock.runFor(500);
    const p = s.op.made[0]!;
    p.inferHang = true;
    const n0 = p.calls.length;
    // Chạy tới khi rollout xin cụm kế tiếp (treo ở policy).
    while (p.calls.length === n0) await s.clock.runFor(P);
    const sig = p.signals.at(-1)!;
    expect(sig.aborted).toBe(false);
    const chunks = (await s.rt.getRollout())!.chunks;
    const t0 = s.clock.now();
    p.drop({ connected: false });
    // Huỷ ngay lúc nhận sự kiện, trước tick kế.
    expect(sig.aborted).toBe(true);
    p.inferHang = false;
    p.drop({ connected: true });
    await s.clock.runFor(1_000);
    expect(faultOf(s.events['runtime.state'])?.payload.error?.code).toBe('policy.disconnected');
    expect(p.calls).toHaveLength(n0 + 1);
    expect((await s.rt.getRollout())!.chunks).toBe(chunks);
    expect(s.follower.sent.filter((r) => r.t > t0)).toHaveLength(0);
  });

  it('connected: true không làm gì; hết rollout thì gỡ bộ nghe kết nối', async () => {
    const s = await setup();
    await s.load();
    await s.clock.drive(s.rt.startRollout({}));
    const p = s.op.made[0]!;
    expect(p.listeners).toBe(1);
    p.drop({ connected: true });
    await s.clock.runFor(500);
    expect(await s.rt.getState()).toBe('rollout');
    await s.clock.drive(s.rt.stop());
    expect(p.listeners).toBe(0);
  });

  const CAM_SPEC = makeSpec({ cameras: [{ name: 'front', width: 8, height: 6 }] });
  for (const [label, mode] of [
    ['nguồn ảnh báo camera.disconnected', 'reject'],
    ['nguồn ảnh ném lỗi không mã camera', 'error'],
  ] as const) {
    it(`lỗi ảnh giữa rollout (${label}): fault camera.disconnected ≤ 1 tick, không lệnh nào sau đó`, async () => {
      const s = await setup({ spec: CAM_SPEC });
      await s.load();
      await s.clock.drive(s.rt.startRollout({}));
      await s.clock.runFor(1_000);
      expect((await s.rt.getRollout())!.phase).toBe('running');
      s.cam.fail = mode === 'reject' ? true : new Error('ống ảnh vỡ');
      await s.clock.runFor(2_000);
      const t0 = s.cam.failedAt[0]!;
      expect(s.cam.failedAt).toHaveLength(1); // lần lỗi đầu là đủ, không thử lại
      const f = faultOf(s.events['runtime.state']);
      expect(f?.payload.error?.code).toBe('camera.disconnected');
      expect(f!.t - t0).toBeLessThanOrEqual(P + 1);
      // Hàng đợi còn bước đã suy luận nhưng không bước nào được chạy sau lúc mất ảnh: chỉ còn lệnh của chính tick
      // xin ảnh (đã tính xong trước khi lỗi tới, ghi xuống bus sau đó ~1 ms), không lệnh nào của tick sau.
      expect(s.follower.sent.filter((r) => r.t > t0 + P / 2)).toHaveLength(0);
      const st = (await s.rt.getRollout())!;
      expect(st).toMatchObject({ phase: 'closed', failures: 1 });
      expect(st.lastError?.code).toBe('camera.disconnected');
    });
  }
});
