// SPDX-License-Identifier: Apache-2.0
// Phía phục vụ RPC (chạy trong worker): nhận yêu cầu, gọi handler, trả { id, ok, result | error }.
import {
  CONTRACTS_VERSION,
  RPC_READY_EVENT,
  type RpcEmitter,
  type RpcEventMap,
  type RpcHandlers,
  type RpcMethodMap,
  type RpcOutbound,
} from '@faibotic/contracts';
import type { Endpoint } from './endpoint.ts';
import { RpcError, toContractError } from './rpc-error.ts';

interface IncomingRequest {
  id: number;
  method: string;
  params: unknown;
}

function isRequest(data: unknown): data is IncomingRequest {
  if (typeof data !== 'object' || data === null) return false;
  const d = data as Record<string, unknown>;
  return typeof d['id'] === 'number' && typeof d['method'] === 'string';
}

/** Bắt đầu phục vụ trên một đầu kênh; gửi `rpc.ready` ngay. Trả về bộ phát sự kiện và hàm dừng. */
export function serveRpc<M extends RpcMethodMap, E extends RpcEventMap>(
  endpoint: Endpoint,
  handlers: RpcHandlers<M>,
): RpcEmitter<E> & { stop(): void } {
  const send = (msg: RpcOutbound<M, E>, transfer: Transferable[] = []): void => {
    endpoint.postMessage(msg, transfer);
  };
  const table = handlers as Readonly<Record<string, (params: unknown) => unknown>>;

  const onMessage = (event: MessageEvent): void => {
    const data: unknown = event.data;
    if (!isRequest(data)) return;
    const { id, method, params } = data;
    const handler = Object.hasOwn(table, method) ? table[method] : undefined;
    if (handler === undefined) {
      const error = new RpcError('runtime.unknown_method', `Không có phương thức ${method}`);
      send({ id, ok: false, error: toContractError(error) });
      return;
    }
    Promise.resolve()
      .then(() => handler(params))
      .then(
        (result) => send({ id, ok: true, result } as RpcOutbound<M, E>),
        (e: unknown) => send({ id, ok: false, error: toContractError(e) }),
      );
  };

  endpoint.addEventListener('message', onMessage);
  endpoint.start?.();
  send({ event: RPC_READY_EVENT, payload: { contractsVersion: CONTRACTS_VERSION } });

  return {
    emit(event, payload, transfer) {
      send({ event, payload }, transfer ? [...transfer] : []);
    },
    stop() {
      endpoint.removeEventListener('message', onMessage);
    },
  };
}
