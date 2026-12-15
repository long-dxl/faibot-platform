// SPDX-License-Identifier: Apache-2.0
// Điểm vào policy.worker (WP-503, PLAN mục 3.10). Main tạo worker rồi gửi một đầu `MessageChannel` bằng
// `{ type: POLICY_WORKER_PORT }` kèm transfer; đầu kia giao cho control.worker. Worker phục vụ cổng policy,
// mở model từ Cache Storage (main đã tải bằng `HubAuth`), không gọi mạng tới Hub, không cầm token.
/// <reference lib="webworker" />
import { POLICY_WORKER_PORT, policyOpener } from './opener.ts';
import { servePolicyLink } from '../link/serve.ts';
import { browserDeps } from './browser.ts';

declare const self: DedicatedWorkerGlobalScope;

const opener = policyOpener(browserDeps(self));
self.addEventListener('message', (ev: MessageEvent<{ type?: unknown }>) => {
  const port = ev.ports[0];
  if (ev.data.type === POLICY_WORKER_PORT && port !== undefined) servePolicyLink(port, opener);
});
