// SPDX-License-Identifier: Apache-2.0
// `PolicyOpener` thật của policy.worker: `openBrowserPolicy` trên model trong cache. Tách khỏi điểm vào để
// test được trong Node với ORT giả.
import type { PolicySelfTest } from '../contracts.ts';
import type { PolicyOpener } from '../link/serve.ts';
import type { BrowserDeps } from './browser.ts';
import { openBrowserPolicy } from './open.ts';

/** Loại thông điệp main dùng để giao cổng policy cho worker. */
export { POLICY_WORKER_PORT } from './port-name.ts';

export function policyOpener(deps: BrowserDeps & { wasmPaths?: string }): PolicyOpener {
  return async (req, signal, onPhase) => {
    const r = await openBrowserPolicy({
      ...deps,
      repo: req.repo,
      revision: req.revision,
      signal,
      onPhase,
      ...(req.selfTest === undefined ? {} : { selfTest: req.selfTest }),
    });
    const selfTest: PolicySelfTest = {
      p95Ms: r.selfTest.p95Ms,
      warmupMs: r.selfTest.warmupMs.reduce((s, x) => s + x, 0),
      runs: r.selfTest.samplesMs.length,
      thresholdMs: r.selfTest.thresholdMs,
      inferTimeoutMs: r.selfTest.inferTimeoutMs,
      executionProvider: r.executionProvider,
      ...(r.fallbackReason === undefined ? {} : { fallbackReason: r.fallbackReason }),
    };
    return { policy: r.policy, selfTest };
  };
}
