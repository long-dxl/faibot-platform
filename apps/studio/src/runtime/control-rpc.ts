// SPDX-License-Identifier: Apache-2.0
// Client RPC tới control.worker với hạn theo phương thức (`control-timeouts.ts`). Tách khỏi `control-client.ts`
// (nhập worker qua `?worker` của Vite) để test trong Node dùng đúng client của Platform.
import { CONTROL_RPC_OPTIONS } from './control-timeouts.ts';
import type { Endpoint } from './endpoint.ts';
import { createRpcClient, type ReadyRpcClient } from './rpc-client.ts';
import type { ControlEvents, ControlMethods } from './session.ts';

/** Client RPC tới control.worker. */
export type ControlClient = ReadyRpcClient<ControlMethods, ControlEvents>;

/** Client RPC tới control.worker: hạn mặc định cho mọi lệnh, riêng `loadPolicy` theo `LOAD_POLICY_RPC_TIMEOUT_MS`. */
export function createControlClient(endpoint: Endpoint): ControlClient {
  return createRpcClient<ControlMethods, ControlEvents>(endpoint, CONTROL_RPC_OPTIONS);
}
