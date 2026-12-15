// SPDX-License-Identifier: Apache-2.0
// Cổng policy (PLAN mục 3.10): bộ chuyển `PolicyRuntime` ở control.worker ↔ `servePolicyLink` ở
// policy.worker, nối bằng `MessageChannel` của Node. Đi qua test hợp đồng C11; thêm `not_cached`, `cancel`,
// `infer` chồng, `link_version`, và policy.worker không gọi `fetch`.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionChunk, Observation, PolicyRuntime } from '../contracts.ts';
import { POLICY_LINK_VERSION } from '../contracts.ts';
import { PolicyError } from '../errors.ts';
import { FakePolicyRuntime } from '../fake/fake-policy.ts';
import { downloadModelToCache } from '../onnx/model-cache.ts';
import { neutralObservation } from '../onnx/self-test.ts';
import { describePolicyRuntimeContract, makeObservation } from '../testing/policy-contract.ts';
import {
  MemCaches,
  REPO,
  SHA_A,
  SHA_B,
  codeOf,
  fakeHub,
  ortOnWasm,
  tinyFiles,
  tinySpec,
} from '../testing/fakes.ts';
import { policyOpener } from '../worker/opener.ts';
import { PolicyLinkRuntime } from './client.ts';
import { servePolicyLink, type PolicyOpener } from './serve.ts';

const ports: MessagePort[] = [];
afterEach(() => {
  for (const p of ports.splice(0)) p.close();
  vi.restoreAllMocks();
});

function channel(): [MessagePort, MessagePort] {
  const c = new MessageChannel();
  ports.push(c.port1, c.port2);
  return [c.port1, c.port2];
}

const SELF_TEST = { p95Ms: 40, warmupMs: 900, runs: 20, thresholdMs: 100 };

function fakeOpener(
  make: () => PolicyRuntime = () => new FakePolicyRuntime({ spec: tinySpec, seed: 7 }),
): PolicyOpener & { opened: PolicyRuntime[] } {
  const opened: PolicyRuntime[] = [];
  const f = (async (_req, _signal, onPhase) => {
    const policy = make();
    opened.push(policy);
    onPhase('session');
    await policy.load();
    return { policy, selfTest: SELF_TEST };
  }) as PolicyOpener & { opened: PolicyRuntime[] };
  f.opened = opened;
  return f;
}

function linked(opener: PolicyOpener, revision = SHA_A, extra: object = {}): PolicyLinkRuntime {
  const [a, b] = channel();
  servePolicyLink(b, opener);
  return new PolicyLinkRuntime(a, { repo: REPO, revision, ...extra });
}

/** Gửi lệnh thô và chờ ack cùng seq. */
function raw(port: MessagePort, msg: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const l = (ev: MessageEvent): void => {
      const d = ev.data as Record<string, unknown>;
      if (d['type'] === 'ack' && d['seq'] === msg['seq']) {
        port.removeEventListener('message', l);
        resolve(d);
      }
    };
    port.addEventListener('message', l);
    port.start();
    port.postMessage(msg);
  });
}

describePolicyRuntimeContract('PolicyLinkRuntime → FakePolicyRuntime qua MessageChannel', () =>
  linked(fakeOpener(), SHA_A, { transfer: false }),
);

/** Policy giả có `infer` chờ tới khi thả. */
class GatedPolicy extends FakePolicyRuntime {
  gates: (() => void)[] = [];
  disposedCount = 0;
  constructor() {
    super({ spec: tinySpec, seed: 1 });
  }
  override async infer(o: Observation, signal?: AbortSignal): Promise<ActionChunk> {
    await new Promise<void>((r) => this.gates.push(r));
    return super.infer(o, signal);
  }
  override async dispose(): Promise<void> {
    this.disposedCount++;
    await super.dispose();
  }
}

describe('cổng policy', () => {
  it('đường thật: main tải vào cache, worker mở từ cache bằng ORT (wasm thay WebGPU), không gọi fetch', async () => {
    const caches = new MemCaches();
    await downloadModelToCache({
      repo: REPO,
      revision: SHA_A,
      caches,
      fetch: fakeHub(tinyFiles).fetch,
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const phases: string[] = [];
    const opener = policyOpener({
      gpu: { requestAdapter: () => Promise.resolve({}) },
      caches,
      importOrt: () => Promise.resolve(ortOnWasm()),
    });
    const p = linked(opener, SHA_A, {
      selfTest: { runs: 3, thresholdMs: 60_000 },
      onPhase: (ph: string) => phases.push(ph),
    });
    const spec = await p.load();
    expect(spec).toEqual(tinySpec);
    expect(phases).toEqual(['session', 'warmup', 'self_test']);
    expect(p.selfTest()).toMatchObject({ runs: 3, thresholdMs: 60_000 });
    const obs = neutralObservation(tinySpec, 5);
    const c = await p.infer(obs);
    expect(c.tick).toBe(5);
    expect(c.steps).toBe(tinySpec.chunkSize);
    expect(c.actions).toBeInstanceOf(Float32Array);
    expect(c.actions.length).toBe(tinySpec.chunkSize * tinySpec.actionNames.length);
    // State và ảnh đã chuyển bằng transfer.
    expect(obs.state.length).toBe(0);
    await p.dispose();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('detach sau open lỗi: cổng còn dùng được cho bộ chuyển mới (không gửi dispose)', async () => {
    const caches = new MemCaches();
    const opener = policyOpener({
      gpu: { requestAdapter: () => Promise.resolve({}) },
      caches,
      importOrt: () => Promise.resolve(ortOnWasm()),
    });
    const [a, b] = channel();
    servePolicyLink(b, opener);
    const first = new PolicyLinkRuntime(a, { repo: REPO, revision: SHA_A });
    expect((await codeOf(first.load())).detail).toEqual({ reason: 'not_cached' });
    first.detach();
    first.detach();
    expect((await codeOf(first.infer(neutralObservation(tinySpec, 0)))).code).toBe(
      'policy.disposed',
    );
    await downloadModelToCache({
      repo: REPO,
      revision: SHA_A,
      caches,
      fetch: fakeHub(tinyFiles).fetch,
    });
    const second = new PolicyLinkRuntime(a, {
      repo: REPO,
      revision: SHA_A,
      selfTest: { runs: 1, thresholdMs: 60_000 },
    });
    expect(await second.load()).toEqual(tinySpec);
    await second.dispose();
  });

  it('chưa có trong cache: load_failed not_cached (UI tải lại), không gọi fetch', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const opener = policyOpener({
      gpu: { requestAdapter: () => Promise.resolve({}) },
      caches: new MemCaches(),
      importOrt: () => Promise.resolve(ortOnWasm()),
    });
    const r = await codeOf(linked(opener).load());
    expect(r).toEqual({ code: 'policy.load_failed', detail: { reason: 'not_cached' } });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('lệch phiên bản cổng: load_failed link_version', async () => {
    const opener = fakeOpener();
    const r = await codeOf(linked(opener, SHA_A, { version: POLICY_LINK_VERSION + 1 }).load());
    expect(r.code).toBe('policy.load_failed');
    expect(r.detail).toMatchObject({ reason: 'link_version', expected: POLICY_LINK_VERSION });
    expect(opener.opened).toHaveLength(0);
  });

  it('infer chồng: policy.busy; cái đầu vẫn xong', async () => {
    const g = new GatedPolicy();
    const p = linked(
      fakeOpener(() => g),
      SHA_A,
      { transfer: false },
    );
    await p.load();
    const first = p.infer(makeObservation(tinySpec, 0, 1));
    expect(await codeOf(p.infer(makeObservation(tinySpec, 1, 1)))).toMatchObject({
      code: 'policy.busy',
    });
    await vi.waitFor(() => expect(g.gates).toHaveLength(1));
    g.gates[0]!();
    expect((await first).tick).toBe(0);
  });

  it('cancel infer qua AbortSignal: policy.aborted ngay; lệnh sau chạy được', async () => {
    const g = new GatedPolicy();
    const p = linked(
      fakeOpener(() => g),
      SHA_A,
      { transfer: false },
    );
    await p.load();
    const ac = new AbortController();
    const pending = p.infer(makeObservation(tinySpec, 0, 1), ac.signal);
    await vi.waitFor(() => expect(g.gates).toHaveLength(1));
    ac.abort();
    expect(await codeOf(pending)).toMatchObject({ code: 'policy.aborted' });
    g.gates[0]!();
    await vi.waitFor(async () => {
      const next = p.infer(makeObservation(tinySpec, 2, 1));
      await vi.waitFor(() => expect(g.gates.length).toBeGreaterThan(1));
      g.gates.at(-1)!();
      expect((await next).tick).toBe(2);
    });
  });

  it('cancel open: policy.aborted; policy mở xong muộn thì được giải phóng', async () => {
    const g = new GatedPolicy();
    let release!: () => void;
    const opener: PolicyOpener = async (_r, _s, onPhase) => {
      onPhase('session');
      await new Promise<void>((r) => (release = r));
      await g.load();
      return { policy: g, selfTest: SELF_TEST };
    };
    const phases: string[] = [];
    const p = linked(opener, SHA_A, { onPhase: (ph: string) => phases.push(ph) });
    const ac = new AbortController();
    const pending = p.load(ac.signal);
    await vi.waitFor(() => expect(phases).toEqual(['session']));
    ac.abort();
    expect(await codeOf(pending)).toMatchObject({ code: 'policy.aborted' });
    // Đợi worker nhận `cancel` (phía gọi đã trả lỗi ngay) rồi mới để `open` xong.
    await new Promise((r) => setTimeout(r, 30));
    release();
    await vi.waitFor(() => expect(g.disposedCount).toBe(1));
  });

  it('quá hạn open: policy.timeout và gửi cancel', async () => {
    const opener: PolicyOpener = () => new Promise(() => undefined);
    const r = await codeOf(linked(opener, SHA_A, { openTimeoutMs: 20 }).load());
    expect(r.code).toBe('policy.timeout');
    expect(r.detail).toEqual({ cmd: 'open', timeoutMs: 20 });
  });

  it('lệnh thô: cancel tới muộn ack ok; not_loaded trước open; open lại cùng commit trả spec cũ, khác commit busy; sau dispose là disposed', async () => {
    const [a, b] = channel();
    servePolicyLink(b, fakeOpener());
    const open = (seq: number, revision: string) => ({
      type: 'open',
      seq,
      version: POLICY_LINK_VERSION,
      repo: REPO,
      revision,
    });
    expect(await raw(a, { type: 'cancel', seq: 1, target: 99 })).toEqual({
      type: 'ack',
      seq: 1,
      ok: true,
    });
    const obs = makeObservation(tinySpec, 0, 1);
    expect(await raw(a, { type: 'infer', seq: 2, observation: obs })).toMatchObject({
      ok: false,
      error: { code: 'policy.not_loaded' },
    });
    const o1 = await raw(a, open(3, SHA_A));
    expect(o1).toMatchObject({ ok: true, spec: tinySpec, selfTest: SELF_TEST });
    expect(await raw(a, open(4, SHA_A))).toMatchObject({ ok: true, spec: tinySpec });
    expect(await raw(a, open(5, SHA_B))).toMatchObject({
      ok: false,
      error: { code: 'policy.busy' },
    });
    expect(await raw(a, { type: 'reset', seq: 6 })).toEqual({ type: 'ack', seq: 6, ok: true });
    expect(await raw(a, { type: 'dispose', seq: 7 })).toEqual({ type: 'ack', seq: 7, ok: true });
    expect(await raw(a, { type: 'dispose', seq: 8 })).toEqual({ type: 'ack', seq: 8, ok: true });
    expect(await raw(a, open(9, SHA_A))).toMatchObject({
      ok: false,
      error: { code: 'policy.disposed' },
    });
    expect(await raw(a, { type: 'infer', seq: 10, observation: obs })).toMatchObject({
      ok: false,
      error: { code: 'policy.disposed' },
    });
  });

  it('lỗi từ worker giữ mã và detail (webgpu_unavailable too_slow)', async () => {
    const opener: PolicyOpener = () =>
      Promise.reject(
        new PolicyError('policy.webgpu_unavailable', 'chậm', {
          detail: { reason: 'too_slow', p95Ms: 130, thresholdMs: 100, runs: 20 },
        }),
      );
    expect(await codeOf(linked(opener).load())).toEqual({
      code: 'policy.webgpu_unavailable',
      detail: { reason: 'too_slow', p95Ms: 130, thresholdMs: 100, runs: 20 },
    });
  });
});
