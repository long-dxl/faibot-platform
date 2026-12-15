// SPDX-License-Identifier: Apache-2.0
// WP-504: chế độ rollout trên tay giả. Policy theo kịch bản (C11) → hàng đợi action → `ControlLoop` → lớp an
// toàn → `sendAction`. Kiểm: giữ vị trí khi chờ cụm đầu, hàng đợi không cạn, mọi lệnh qua giới hạn bước,
// policy chậm/lỗi/treo thì vào `fault` đúng mã, kiểm chữ ký trước khi bật torque, dừng khẩn và dừng huỷ suy luận.
import type {
  ActionChunk,
  Observation,
  PolicyKind,
  PolicyRuntime,
  PolicySpec,
} from '@faibotic/contracts';
import { chunkInferTimeoutMs } from '@faibotic/policy';
import { describe, expect, it } from 'vitest';
import { Runtime, VirtualClock } from '../src/index.ts';
import {
  PolicyRollout,
  ROLLOUT_DEFAULTS,
  rolloutInferTimeoutMs,
  type PolicyRolloutRequest,
  type RolloutImageSource,
} from '../src/rollout/index.ts';
import { MOTORS, connectArm, harness } from './fakes.ts';

const NAMES = MOTORS.map((m) => `${m}.pos`);
const P = 1000 / 30;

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

type Behave = 'ok' | 'hang' | Error;

/** Policy theo kịch bản: action = state + `offset(i, j)`; trễ và lỗi theo lần gọi. */
class ScriptPolicy implements PolicyRuntime {
  /** `onnx-web` để giả policy chạy trong trình duyệt (hạn suy luận theo chu kỳ cụm), `remote` cho bridge. */
  kind: PolicyKind = 'fake';
  readonly calls: Observation[] = [];
  readonly signals: (AbortSignal | undefined)[] = [];
  readonly chunks: ActionChunk[] = [];
  resets = 0;
  loads = 0;
  latencyMs = 40;
  behave: (n: number) => Behave = () => 'ok';
  offset: (i: number, j: number) => number = (i) => 0.05 * i;
  private loaded = false;
  constructor(
    private readonly clock: VirtualClock,
    private readonly s: PolicySpec = makeSpec(),
  ) {}
  load(): Promise<PolicySpec> {
    this.loads++;
    this.loaded = true;
    return Promise.resolve(this.s);
  }
  spec(): PolicySpec | null {
    return this.loaded ? this.s : null;
  }
  async infer(obs: Observation, signal?: AbortSignal): Promise<ActionChunk> {
    const n = this.calls.push(obs);
    this.signals.push(signal);
    const b = this.behave(n);
    if (b === 'hang') {
      return new Promise((_, reject) =>
        signal?.addEventListener('abort', () => reject(coded('policy.aborted'))),
      );
    }
    await this.clock.sleepUntil(this.clock.now() + this.latencyMs);
    if (b instanceof Error) throw b;
    const dim = this.s.actionNames.length;
    const steps = this.s.chunkSize;
    const actions = new Float32Array(steps * dim);
    for (let i = 0; i < steps; i++)
      for (let j = 0; j < dim; j++) actions[i * dim + j] = (obs.state[j] ?? 0) + this.offset(i, j);
    const c = { tick: obs.tick, steps, actionDim: dim, actions, inferenceMs: this.latencyMs };
    this.chunks.push(c);
    return c;
  }
  reset(): Promise<void> {
    this.resets++;
    return Promise.resolve();
  }
  dispose(): Promise<void> {
    return Promise.resolve();
  }
}

async function setup(
  o: {
    spec?: PolicySpec;
    req?: Partial<PolicyRolloutRequest>;
    tune?: (p: ScriptPolicy) => void;
  } = {},
) {
  const clock = new VirtualClock();
  const h = harness(clock);
  const rt = new Runtime(h.deps);
  await connectArm(clock, rt, h, 'follower');
  const policy = new ScriptPolicy(clock, o.spec);
  o.tune?.(policy);
  const start = (req: Partial<PolicyRolloutRequest> = {}) =>
    clock.drive(rt.startPolicyRollout({ policy, ...o.req, ...req }));
  return { clock, rt, policy, start, ...h };
}

const faultOf = (events: { payload: { state: string; error?: { code: string } } }[]) =>
  events.find((e) => e.payload.state === 'fault')?.payload.error?.code;

describe('WP-504 rollout trên tay giả', () => {
  it('vào rollout: reset policy, giữ vị trí tới cụm đầu, rồi chạy theo cụm; hàng đợi không cạn', async () => {
    const s = await setup();
    const spec = await s.start();
    expect(spec.fps).toBe(30);
    expect(s.policy.resets).toBe(1);
    expect(await s.rt.getState()).toBe('rollout');
    await s.clock.runFor(10_000);
    const st = (await s.rt.getRollout())!;
    expect(st.phase).toBe('running');
    expect(st.primingTicks).toBeGreaterThan(0);
    expect(st.primingTicks).toBeLessThanOrEqual(3);
    expect(st.starvedTicks).toBe(0);
    expect(st.minQueue).toBeGreaterThanOrEqual(1);
    expect(st.failures).toBe(0);
    expect(st.chunks).toBeGreaterThan(5);
    expect(st.actionTicks + st.primingTicks).toBeGreaterThan(290);
    // Mỗi lần xin cụm là một quan sát đúng chữ ký, tick tăng dần.
    const ticks = s.policy.calls.map((c) => c.tick);
    expect([...ticks].sort((a, b) => a - b)).toEqual(ticks);
    expect(s.policy.calls[0]!.state).toHaveLength(6);
    expect(s.events['runtime.state'].some((e) => e.payload.state === 'fault')).toBe(false);
  });

  it('mọi lệnh của policy qua lớp an toàn: policy đòi nhảy +100 vẫn chỉ đi ≤ 5 đơn vị/tick', async () => {
    const s = await setup({ tune: (p) => (p.offset = () => 100) });
    await s.start();
    await s.clock.runFor(3_000);
    const sent = s.follower.sent.map((r) => r.action);
    expect(sent.length).toBeGreaterThan(50);
    let maxStep = 0;
    for (let i = 1; i < sent.length; i++) {
      for (const k of NAMES) {
        const a = sent[i]![k];
        const b = sent[i - 1]![k];
        if (a !== undefined && b !== undefined) maxStep = Math.max(maxStep, Math.abs(a - b));
      }
    }
    expect(maxStep).toBeLessThanOrEqual(5 + 1e-9);
  });

  it('T5.5d ACT chạy wasm: suy luận 0,65–0,73 s trên cụm 100 bước ở 30 Hz (3,3 s), cụm kế tiếp suy luận trong lúc phát cụm hiện tại, hàng đợi không cạn', async () => {
    const s = await setup({
      spec: makeSpec({ chunkSize: 100, nActionSteps: 100 }),
      tune: (p) => {
        p.latencyMs = 700;
        // Dao động như số đo thật trên máy không GPU (p95 0,73 s).
        p.behave = (n) => {
          p.latencyMs = n % 3 === 0 ? 730 : n % 3 === 1 ? 650 : 700;
          return 'ok';
        };
      },
    });
    await s.start();
    await s.clock.runFor(30_000);
    const st = (await s.rt.getRollout())!;
    expect(st.phase).toBe('running');
    expect(st.starvedTicks).toBe(0);
    expect(st.minQueue).toBeGreaterThanOrEqual(1);
    expect(st.failures).toBe(0);
    // Xin cụm kế tiếp khi phần cụm còn lại vẫn dài hơn một lần suy luận.
    expect(st.lowWaterSteps * P).toBeGreaterThan(730);
    // 30 s, mỗi vòng xin–nhận khoảng 100 − lowWater bước: nhiều cụm, không phải chạy hết một cụm rồi chờ.
    expect(st.chunks).toBeGreaterThanOrEqual(10);
    expect(st.actionTicks + st.primingTicks).toBeGreaterThan(890);
    expect(s.events['runtime.state'].some((e) => e.payload.state === 'fault')).toBe(false);
  });

  // ADR 0013, sửa 25/11: hạn suy luận H của policy trong trình duyệt theo chu kỳ cụm. ACT SO-101 (100 bước ở
  // 30 Hz, 3,33 s): H = clamp(1666,7, 1000, 2000) = 1666 ms. Lệnh điều khiển, watchdog, dừng khẩn không đổi.
  const ACT = makeSpec({ chunkSize: 100, nActionSteps: 100 });
  const browser = (p: ScriptPolicy) => (p.kind = 'onnx-web');

  it('T5.5f ACT trong trình duyệt, suy luận 1,2–1,6 s trên cụm 3,3 s: H 1666 ms, cụm kế tiếp xin đủ sớm, 60 s không cạn, không lỗi', async () => {
    const s = await setup({
      spec: ACT,
      tune: (p) => {
        browser(p);
        // Đa số 1,2–1,4 s; cứ 13 lần có một lần 1,6 s, vượt hẳn trễ lớn nhất của 10 lần gần nhất (máy bận
        // hơn lúc tự kiểm). Ngưỡng xin theo trễ gần đây thôi thì lần 1,6 s tới sau khi hàng đợi cạn.
        p.behave = (n) => {
          p.latencyMs = n % 13 === 0 ? 1600 : 1200 + 100 * (n % 3);
          return 'ok';
        };
      },
    });
    await s.start();
    await s.clock.runFor(60_000);
    const st = (await s.rt.getRollout())!;
    expect(s.events['runtime.state'].some((e) => e.payload.state === 'fault')).toBe(false);
    expect(st.phase).toBe('running');
    expect(st.failures).toBe(0);
    expect(st.lastError).toBeNull();
    expect(st.starvedTicks).toBe(0);
    expect(st.minQueue).toBeGreaterThanOrEqual(1);
    expect(s.policy.calls.length).toBeGreaterThanOrEqual(26); // có ít nhất 2 lần 1,6 s
    // Xin cụm khi phần còn lại phủ trọn H: ceil(1666 / 33,3) + 2 = 52 bước.
    expect(st.lowWaterSteps).toBe(52);
    expect(st.lowWaterSteps * P).toBeGreaterThan(1666);
  });

  it('T5.5f ca biên 900–1000 ms, có lần vọt 1,05–1,1 s (số đo máy ảo không GPU 25/11: p95 970–986 ms): không quá hạn, 90 s không cạn', async () => {
    const s = await setup({
      spec: ACT,
      tune: (p) => {
        browser(p);
        p.behave = (n) => {
          p.latencyMs = n % 7 === 0 ? 1100 : n % 5 === 0 ? 1050 : 900 + 20 * (n % 6);
          return 'ok';
        };
      },
    });
    await s.start();
    await s.clock.runFor(90_000);
    const st = (await s.rt.getRollout())!;
    expect(s.events['runtime.state'].some((e) => e.payload.state === 'fault')).toBe(false);
    expect(st.failures).toBe(0);
    expect(st.starvedTicks).toBe(0);
    expect(st.minQueue).toBeGreaterThanOrEqual(1);
    expect(st.inferP95Ms).toBeGreaterThan(1000);
  });

  it('T5.5f suy luận 1,7 s (quá H 1666 ms): huỷ bằng signal, lỗi policy.timeout kèm timeoutMs 1666, phiên vào fault', async () => {
    const s = await setup({ spec: ACT, tune: (p) => ((p.latencyMs = 1200), browser(p)) });
    await s.start();
    await s.clock.runFor(5_000);
    expect((await s.rt.getRollout())!.failures).toBe(0);
    const n0 = s.policy.calls.length;
    s.policy.latencyMs = 1700;
    await s.clock.runFor(10_000);
    const st = (await s.rt.getRollout())!;
    expect(st.lastError).toMatchObject({ code: 'policy.timeout', detail: { timeoutMs: 1666 } });
    expect(st.failures).toBeGreaterThanOrEqual(1);
    expect(s.policy.signals[n0]?.aborted).toBe(true);
    expect(s.events['runtime.state'].some((e) => e.payload.state === 'fault')).toBe(true);
    expect(st.phase).toBe('closed');
  });

  it('policy qua bridge (remote) và policy giả giữ H cũ 1000 ms, cùng cụm 3,3 s', async () => {
    for (const kind of ['remote', 'fake'] as const) {
      // Ngưỡng xin cố định 60 bước (2 s) để hàng đợi còn khi hạn suy luận tới: thấy rõ hạn nào đang áp.
      const s = await setup({
        spec: ACT,
        req: { lowWaterSteps: 60 },
        tune: (p) => {
          p.kind = kind;
          p.latencyMs = 700;
        },
      });
      await s.start();
      await s.clock.runFor(3_000);
      s.policy.latencyMs = 1200;
      await s.clock.runFor(5_000);
      const st = (await s.rt.getRollout())!;
      expect(st.lastError).toMatchObject({ code: 'policy.timeout', detail: { timeoutMs: 1000 } });
    }
    const spec = ACT;
    expect(rolloutInferTimeoutMs(spec, 'remote')).toBe(ROLLOUT_DEFAULTS.inferTimeoutMs);
    expect(rolloutInferTimeoutMs(spec, 'fake')).toBe(1000);
    expect(rolloutInferTimeoutMs(spec, 'onnx-web')).toBe(1666);
  });

  it('policy trong trình duyệt treo giữa rollout: hàng đợi cạn thì watchdog vẫn đưa vào fault, không chờ thêm theo H', async () => {
    const s = await setup({ spec: ACT, tune: (p) => ((p.latencyMs = 1200), browser(p)) });
    await s.start();
    await s.clock.runFor(4_000);
    const n0 = s.policy.calls.length;
    s.policy.behave = (n) => (n > n0 ? 'hang' : 'ok');
    while (s.policy.calls.length === n0) await s.clock.runFor(P);
    const hungAt = s.clock.now();
    await s.clock.runFor(5_000);
    const f = s.events['runtime.state'].find((e) => e.payload.state === 'fault');
    expect(f).toBeDefined();
    // Hàng đợi còn ≤ 52 bước (1,73 s) lúc xin; cạn rồi watchdog của vòng: tổng < 52 bước + 200 ms + 2 tick.
    expect(f!.t - hungAt).toBeLessThanOrEqual(52 * P + 200 + 2 * P);
    expect(s.follower.sent.filter((r) => r.t > f!.t)).toHaveLength(0);
  });

  it('dừng và dừng khẩn không chờ lần suy luận 1,6 s đang chạy', async () => {
    const s = await setup({ spec: ACT, tune: (p) => ((p.latencyMs = 1600), browser(p)) });
    await s.start();
    await s.clock.runFor(4_000);
    const before = s.policy.calls.length;
    while (s.policy.calls.length === before) await s.clock.runFor(P);
    const t0 = s.clock.now();
    await s.clock.drive(s.rt.estop());
    expect(await s.rt.getState()).toBe('estopped');
    expect(s.clock.now() - t0).toBeLessThan(200);
    expect(s.policy.signals.at(-1)?.aborted).toBe(true);
  });

  it('policy chậm hơn hàng đợi: tick cạn không có lệnh mới, watchdog đưa vào fault', async () => {
    const s = await setup({ req: { lowWaterSteps: 1 } });
    await s.start();
    await s.clock.runFor(500);
    s.policy.latencyMs = 600;
    await s.clock.runFor(3_000);
    expect(faultOf(s.events['runtime.state'])).toBe('runtime.watchdog');
    expect((await s.rt.getRollout())!.starvedTicks).toBeGreaterThan(0);
    expect((await s.rt.getRollout())!.phase).toBe('closed');
  });

  it('suy luận lỗi liên tiếp 3 lần khi hàng đợi còn: fault với đúng mã policy.inference_failed', async () => {
    const s = await setup({
      req: { lowWaterSteps: 20 },
      tune: (p) => (p.behave = (n) => (n === 1 ? 'ok' : coded('policy.inference_failed'))),
    });
    await s.start();
    await s.clock.runFor(3_000);
    expect(faultOf(s.events['runtime.state'])).toBe('policy.inference_failed');
    expect((await s.rt.getRollout())!.failures).toBe(3);
  });

  it('lỗi một lần rồi hết: chạy tiếp, không fault', async () => {
    const s = await setup({
      tune: (p) => (p.behave = (n) => (n === 2 ? coded('policy.inference_failed') : 'ok')),
    });
    await s.start();
    await s.clock.runFor(5_000);
    expect(await s.rt.getState()).toBe('rollout');
    expect((await s.rt.getRollout())!.failures).toBe(1);
  });

  it('policy.busy ngay sau khi rollout huỷ lần quá hạn: không tính lỗi liên tiếp, chạy tiếp', async () => {
    const s = await setup({ req: { lowWaterSteps: 20, inferTimeoutMs: 100 } });
    await s.start();
    await s.clock.runFor(1_000);
    // Lần kế tiếp treo (bị huỷ vì quá hạn), rồi 3 lần policy còn bận với lần bị huỷ, rồi bình thường.
    const n0 = s.policy.calls.length;
    s.policy.behave = (n) =>
      n === n0 + 1 ? 'hang' : n <= n0 + 4 ? coded('policy.busy', 'đang suy luận') : 'ok';
    s.policy.latencyMs = 0;
    await s.clock.runFor(3_000);
    expect(await s.rt.getState()).toBe('rollout');
    const st = (await s.rt.getRollout())!;
    expect(st.failures).toBe(1);
    expect(st.lastError?.code).toBe('policy.timeout');
    expect(st.busyAfterCancel).toBe(3);
  });

  it('policy.busy không do rollout huỷ: vẫn là lỗi, 3 lần liền thì fault policy.busy', async () => {
    const s = await setup({
      req: { lowWaterSteps: 20 },
      tune: (p) => (p.behave = (n) => (n === 1 ? 'ok' : coded('policy.busy', 'đang suy luận'))),
    });
    await s.start();
    await s.clock.runFor(3_000);
    expect(faultOf(s.events['runtime.state'])).toBe('policy.busy');
    expect((await s.rt.getRollout())!.busyAfterCancel).toBe(0);
  });

  it('quá hạn → thành công → busy: miễn trừ đã hết, busy tính là lỗi, 3 lần liền thì fault policy.busy', async () => {
    const s = await setup({ req: { lowWaterSteps: 20, inferTimeoutMs: 100 } });
    await s.start();
    await s.clock.runFor(1_000);
    const n0 = s.policy.calls.length;
    s.policy.behave = (n) =>
      n === n0 + 1 ? 'hang' : n === n0 + 2 ? 'ok' : coded('policy.busy', 'đang suy luận');
    s.policy.latencyMs = 0;
    await s.clock.runFor(3_000);
    expect(faultOf(s.events['runtime.state'])).toBe('policy.busy');
    const st = (await s.rt.getRollout())!;
    expect(st.busyAfterCancel).toBe(0);
    expect(st.failures).toBe(4); // 1 quá hạn + 3 busy
  });

  it('policy bận mãi sau lần huỷ: không đếm lỗi nhưng hàng đợi cạn, watchdog vẫn đưa vào fault', async () => {
    const s = await setup({ req: { lowWaterSteps: 5, inferTimeoutMs: 100 } });
    await s.start();
    await s.clock.runFor(1_000);
    const n0 = s.policy.calls.length;
    s.policy.behave = (n) => (n === n0 + 1 ? 'hang' : coded('policy.busy', 'đang suy luận'));
    await s.clock.runFor(3_000);
    expect(faultOf(s.events['runtime.state'])).toBe('runtime.watchdog');
    expect((await s.rt.getRollout())!.busyAfterCancel).toBeGreaterThan(0);
  });

  it('mất kết nối bridge (policy.disconnected): fault ngay lần đầu, không chờ 3 lần', async () => {
    const s = await setup({
      tune: (p) => (p.behave = (n) => (n === 1 ? 'ok' : coded('policy.disconnected'))),
    });
    await s.start();
    await s.clock.runFor(3_000);
    expect(faultOf(s.events['runtime.state'])).toBe('policy.disconnected');
    expect((await s.rt.getRollout())!.failures).toBe(1);
  });

  it('camera treo giữa rollout: hết hạn chờ ảnh thì fault camera.disconnected (timeout) ≤ 1 tick, không lệnh nào sau đó', async () => {
    const spec = makeSpec({ cameras: [{ name: 'front', width: 4, height: 3 }] });
    let hangAt: number | null = null;
    let s: Awaited<ReturnType<typeof setup>> | null = null;
    const images: RolloutImageSource = (req) => {
      if (hangAt === null && s!.clock.now() > 1_500) hangAt = s!.clock.now();
      if (hangAt !== null) {
        return new Promise((_, reject) =>
          req.signal.addEventListener('abort', () => reject(coded('policy.aborted'))),
        );
      }
      return Promise.resolve({ front: { width: 4, height: 3, data: new Uint8Array(36) } });
    };
    s = await setup({ spec, req: { images, inferTimeoutMs: 300, lowWaterSteps: 20 } });
    await s.start();
    await s.clock.runFor(3_000);
    expect(hangAt).not.toBeNull();
    const t0 = hangAt! + 300;
    const f = s.events['runtime.state'].find((e) => e.payload.state === 'fault');
    expect(f?.payload.error?.code).toBe('camera.disconnected');
    expect(f!.t - t0).toBeGreaterThanOrEqual(0);
    expect(f!.t - t0).toBeLessThanOrEqual(P + 1);
    // Hàng đợi còn bước (ngưỡng xin 20/30) nhưng không bước nào chạy sau lúc hết hạn chờ ảnh.
    expect(s.follower.sent.filter((r) => r.t > t0 + P / 2)).toHaveLength(0);
    expect((await s.rt.getRollout())!.lastError).toMatchObject({
      code: 'camera.disconnected',
      detail: { reason: 'timeout' },
    });
  });

  it('policy treo ngay từ cụm đầu: hạn mỗi lần suy luận huỷ bằng signal, vào fault policy.timeout', async () => {
    const s = await setup({
      req: { inferTimeoutMs: 300, firstChunkTimeoutMs: 2_000 },
      tune: (p) => (p.behave = () => 'hang'),
    });
    await s.start();
    await s.clock.runFor(3_000);
    expect(faultOf(s.events['runtime.state'])).toBe('policy.timeout');
    expect(s.policy.signals.every((x) => x?.aborted === true)).toBe(true);
    // Trong lúc chờ: chỉ lệnh giữ vị trí, follower không đi đâu.
    for (const r of s.follower.sent) expect(r.action['shoulder_pan.pos']).toBeCloseTo(0, 6);
  });

  it('chờ cụm đầu quá firstChunkTimeoutMs: fault policy.timeout', async () => {
    const s = await setup({
      req: { inferTimeoutMs: 5_000, firstChunkTimeoutMs: 500 },
      tune: (p) => (p.behave = () => 'hang'),
    });
    await s.start();
    await s.clock.runFor(1_000);
    expect(faultOf(s.events['runtime.state'])).toBe('policy.timeout');
    expect(s.policy.signals[0]?.aborted).toBe(true);
  });

  it('chữ ký không khớp follower: policy.unsupported_model, không configure, không bật torque', async () => {
    const s = await setup({
      spec: makeSpec({ actionNames: ['elbow.pos', ...NAMES.slice(1)] }),
    });
    const configures = s.follower.configures;
    await expect(s.start()).rejects.toMatchObject({ code: 'policy.unsupported_model' });
    expect(s.follower.configures).toBe(configures);
    expect(await s.rt.getState()).toBe('idle');
  });

  it('fps của UI khác fps của policy: policy.unsupported_model', async () => {
    const s = await setup();
    await expect(s.start({ fps: 25 })).rejects.toMatchObject({ code: 'policy.unsupported_model' });
    expect(await s.rt.getState()).toBe('idle');
  });

  it('policy cần ảnh mà không có nguồn camera, hoặc cần task mà thiếu: runtime.invalid_argument', async () => {
    const a = await setup({
      spec: makeSpec({ cameras: [{ name: 'front', width: 4, height: 3 }] }),
    });
    await expect(a.start()).rejects.toMatchObject({ code: 'runtime.invalid_argument' });
    const b = await setup({ spec: makeSpec({ needsTask: true }) });
    await expect(b.start()).rejects.toMatchObject({ code: 'runtime.invalid_argument' });
    await b.start({ task: 'gắp khối' });
    await b.clock.runFor(200);
    expect(b.policy.calls[0]?.task).toBe('gắp khối');
  });

  it('chỉ từ idle; đang rollout thì runtime.invalid_state', async () => {
    const s = await setup();
    await s.start();
    await expect(s.start()).rejects.toMatchObject({ code: 'runtime.invalid_state' });
  });

  it('dừng khẩn giữa lúc suy luận: estopped, suy luận bị huỷ, lượt rollout đóng', async () => {
    const s = await setup({ req: { lowWaterSteps: 20 } });
    await s.start();
    await s.clock.runFor(1_000);
    // Lần xin cụm kế tiếp treo: dừng khẩn đúng lúc nó đang chạy.
    const before = s.policy.calls.length;
    s.policy.behave = () => 'hang';
    while (s.policy.calls.length === before) await s.clock.runFor(P);
    const inflight = s.policy.signals.at(-1);
    expect(inflight?.aborted).toBe(false);
    await s.clock.drive(s.rt.estop());
    expect(await s.rt.getState()).toBe('estopped');
    expect(s.follower.torque).toBe(false);
    expect((await s.rt.getRollout())!.phase).toBe('closed');
    expect(inflight?.aborted).toBe(true);
  });

  it('stop rồi chạy lại: lượt mới, policy reset lần nữa', async () => {
    const s = await setup();
    await s.start();
    await s.clock.runFor(1_000);
    await s.clock.drive(s.rt.stop());
    expect(await s.rt.getState()).toBe('idle');
    expect((await s.rt.getRollout())!.phase).toBe('closed');
    await s.start();
    expect(s.policy.resets).toBe(2);
    await s.clock.runFor(1_000);
    expect((await s.rt.getRollout())!.phase).toBe('running');
  });
});

describe('PolicyRollout (nguồn lệnh, gọi tay)', () => {
  const obs = (k: number, follower: Record<string, number> | null = { 'a.pos': 0 }) => ({
    index: k,
    t: 1_000 + k * P,
    follower,
  });
  const spec1 = makeSpec({
    stateNames: ['a.pos'],
    actionNames: ['a.pos'],
    chunkSize: 10,
    nActionSteps: 10,
  });

  it('tick tính theo thời gian: vòng bỏ tick thì bước của cụm cũng bị bỏ tương ứng', async () => {
    const clock = new VirtualClock();
    const p = new ScriptPolicy(clock, spec1);
    p.latencyMs = 0;
    p.offset = (i) => i;
    await p.load();
    const r = new PolicyRollout({ spec: spec1, clock, options: { policy: p, lowWaterSteps: 2 } });
    expect(r.source(obs(0))).toEqual({ 'a.pos': 0 }); // giữ vị trí, xin cụm cho tick 0
    await clock.runFor(1);
    expect(r.source({ ...obs(1), t: 1_000 + 1 * P })).toEqual({ 'a.pos': 1 });
    // Vòng trễ: lần gọi kế tiếp ở mốc của tick 4 → lấy bước 4, bước 2–3 đã qua.
    expect(r.source({ index: 2, t: 1_000 + 4 * P, follower: { 'a.pos': 0 } })).toEqual({
      'a.pos': 4,
    });
    expect(r.status().tick).toBe(4);
  });

  it('chưa đọc được follower ở tick đầu: không lệnh, không xin cụm', () => {
    const clock = new VirtualClock();
    const p = new ScriptPolicy(clock, spec1);
    const r = new PolicyRollout({ spec: spec1, clock, options: { policy: p } });
    expect(r.source(obs(0, null))).toBeNull();
    expect(p.calls).toHaveLength(0);
  });

  it('cụm có NaN: không vào hàng đợi, tính là lỗi', async () => {
    const clock = new VirtualClock();
    const p = new ScriptPolicy(clock, spec1);
    p.latencyMs = 0;
    p.offset = () => Number.NaN;
    await p.load();
    const r = new PolicyRollout({ spec: spec1, clock, options: { policy: p } });
    void r.source(obs(0));
    await clock.runFor(1);
    expect(r.source(obs(1))).toEqual({ 'a.pos': 0 }); // vẫn giữ vị trí
    expect(r.status().failures).toBe(1);
    expect(r.status().lastError?.code).toBe('policy.inference_failed');
  });

  it('close(): hàng đợi về 0, không trả lệnh nữa, suy luận đang chạy bị huỷ', async () => {
    const clock = new VirtualClock();
    const p = new ScriptPolicy(clock, spec1);
    p.latencyMs = 0;
    await p.load();
    const r = new PolicyRollout({ spec: spec1, clock, options: { policy: p, lowWaterSteps: 2 } });
    void r.source(obs(0));
    await clock.runFor(1);
    void r.source(obs(1));
    expect(r.status().queue).toBeGreaterThan(0);
    p.behave = () => 'hang';
    for (let k = 2; p.calls.length < 2; k++) {
      void r.source(obs(k));
      await clock.runFor(1);
    }
    r.close();
    expect(r.status()).toMatchObject({ phase: 'closed', queue: 0 });
    expect(p.signals.at(-1)?.aborted).toBe(true);
    expect(r.source(obs(50))).toBeNull();
  });

  it('lowWaterSteps sai miền: runtime.invalid_argument', () => {
    const clock = new VirtualClock();
    const p = new ScriptPolicy(clock, spec1);
    for (const lw of [0, 10, 1.5]) {
      expect(
        () => new PolicyRollout({ spec: spec1, clock, options: { policy: p, lowWaterSteps: lw } }),
      ).toThrow(expect.objectContaining({ code: 'runtime.invalid_argument' }) as Error);
    }
  });

  it('ngưỡng tự tính theo trễ suy luận: trễ 200 ms ở 30 Hz → ≥ 8 bước', async () => {
    const clock = new VirtualClock();
    const p = new ScriptPolicy(clock, spec1);
    p.latencyMs = 200;
    await p.load();
    const r = new PolicyRollout({ spec: spec1, clock, options: { policy: p } });
    expect(r.lowWaterSteps).toBe(2);
    void r.source(obs(0));
    await clock.runFor(250);
    void r.source(obs(8));
    expect(r.lowWaterSteps).toBe(Math.ceil(200 / P) + 2);
  });
});

describe('hạn suy luận H theo chu kỳ cụm (ADR 0013, sửa 25/11)', () => {
  it('runtime và ngưỡng tự kiểm của @faibotic/policy dùng cùng H cho policy trong trình duyệt', () => {
    for (const fps of [10, 15, 20, 30, 50, 60]) {
      for (const chunkSize of [1, 10, 30, 50, 60, 61, 90, 100, 120, 200, 400]) {
        const spec = { chunkSize, fps };
        expect(rolloutInferTimeoutMs(spec, 'onnx-web')).toBe(chunkInferTimeoutMs(spec));
      }
    }
  });

  it('kẹp trong [1000, 2000] ms; policy từng bước và cụm ≤ 2 s giữ 1000 ms', () => {
    expect(rolloutInferTimeoutMs({ chunkSize: 1, fps: 30 }, 'onnx-web')).toBe(1000);
    expect(rolloutInferTimeoutMs({ chunkSize: 60, fps: 30 }, 'onnx-web')).toBe(1000);
    expect(rolloutInferTimeoutMs({ chunkSize: 100, fps: 30 }, 'onnx-web')).toBe(1666);
    expect(rolloutInferTimeoutMs({ chunkSize: 400, fps: 30 }, 'onnx-web')).toBe(2000);
  });

  it('inferTimeoutMs truyền tay vẫn thắng; PolicyRollout báo H đang áp', () => {
    const clock = new VirtualClock();
    const mk = (kind: PolicyKind, inferTimeoutMs?: number) => {
      const policy = new ScriptPolicy(clock, makeSpec({ chunkSize: 100, nActionSteps: 100 }));
      policy.kind = kind;
      return new PolicyRollout({
        spec: makeSpec({ chunkSize: 100, nActionSteps: 100 }),
        clock,
        options: { policy, ...(inferTimeoutMs === undefined ? {} : { inferTimeoutMs }) },
      });
    };
    expect(mk('onnx-web').inferTimeoutMs).toBe(1666);
    expect(mk('remote').inferTimeoutMs).toBe(1000);
    expect(mk('onnx-web', 300).inferTimeoutMs).toBe(300);
    // Ngưỡng xin cụm: policy trong trình duyệt có sàn theo H; bridge chỉ theo trễ đo được.
    expect(mk('onnx-web').lowWaterSteps).toBe(Math.ceil(1666 / P) + 2);
    expect(mk('remote').lowWaterSteps).toBe(2);
  });
});
