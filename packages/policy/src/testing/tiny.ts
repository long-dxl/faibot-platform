// SPDX-License-Identifier: Apache-2.0
// Model tí hon (`tools/export-onnx/tiny/tiny-act.onnx`, chữ ký ACT) chạy theo
// đường của Studio cho test của gói khác (rollout của runtime, T5.2): main tải vào Cache Storage → policy.worker
// mở từ cache bằng `policyOpener` → cổng policy (`MessageChannel` của Node) → `PolicyLinkRuntime` ở phía
// control. Khác bản thật đúng một chỗ: ORT mở phiên bằng EP wasm thay cho WebGPU (máy chạy test không có GPU),
// nên không đo thời gian ở đây. Chỉ dùng trong Node; nạp lười qua `@faibotic/policy/testing`.
/// <reference types="node" />
import { PolicyLinkRuntime, type PolicyLinkOptions } from '../link/client.ts';
import { servePolicyLink } from '../link/serve.ts';
import { downloadModelToCache } from '../onnx/model-cache.ts';
import { policyOpener } from '../worker/opener.ts';
import { MemCaches, REPO, SHA_A, fakeHub, ortOnWasm, tinyFiles } from './fakes.ts';

export { tinyModel, tinySpec } from './fakes.ts';

/** Policy tí hon qua cổng policy; `close` đóng hai đầu cổng. */
export interface TinyLinkedPolicy {
  readonly policy: PolicyLinkRuntime;
  close(): void;
}

/**
 * Dựng `PolicyLinkRuntime` trên model tí hon. Tự đo sau khi nạp chạy thật (wasm) nhưng ngưỡng nới rộng, vì
 * phép đo thời gian chỉ có nghĩa trên WebGPU (đo trên Mac).
 */
export async function tinyLinkedPolicy(
  options: Partial<Omit<PolicyLinkOptions, 'repo' | 'revision'>> = {},
): Promise<TinyLinkedPolicy> {
  const caches = new MemCaches();
  await downloadModelToCache({
    repo: REPO,
    revision: SHA_A,
    caches,
    fetch: fakeHub(tinyFiles).fetch,
  });
  const channel = new MessageChannel();
  const stop = servePolicyLink(
    channel.port2,
    policyOpener({
      gpu: { requestAdapter: () => Promise.resolve({}) },
      caches,
      importOrt: () => Promise.resolve(ortOnWasm()),
    }),
  );
  const policy = new PolicyLinkRuntime(channel.port1, {
    selfTest: { warmup: 1, runs: 2, thresholdMs: 60_000 },
    ...options,
    repo: REPO,
    revision: SHA_A,
  });
  return {
    policy,
    close: () => {
      stop();
      channel.port1.close();
      channel.port2.close();
    },
  };
}
