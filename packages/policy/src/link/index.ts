// SPDX-License-Identifier: Apache-2.0
// `@faibotic/policy/link`: bộ chuyển `PolicyRuntime` qua cổng policy cho control.worker. Không nhập ORT.
export { PolicyLinkRuntime, type PolicyLinkOptions } from './client.ts';
export type { PortLike } from './port.ts';
export { POLICY_LINK_VERSION } from '../contracts.ts';
export type { PolicyLinkFromPolicy, PolicyLinkToPolicy, PolicySelfTest } from '../contracts.ts';
export { POLICY_WORKER_PORT } from '../worker/port-name.ts';
