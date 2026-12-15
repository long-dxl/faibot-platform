// SPDX-License-Identifier: Apache-2.0
// Phía gọi RPC (main thread): mỗi lời gọi một id, chờ trả lời có hạn giờ, nhận sự kiện một chiều.
import {
  CONTRACTS_VERSION,
  RPC_READY_EVENT,
  type ContractError,
  type RpcClient,
  type RpcEventMap,
  type RpcMethodMap,
  type RpcReadyPayload,
} from '@faibotic/contracts';
import type { Endpoint } from './endpoint.ts';
import { RpcError } from './rpc-error.ts';

interface Pending {
  resolve(value: unknown): void;
  reject(reason: RpcError): void;
  timer: ReturnType<typeof setTimeout>;
}

/** Hạn mặc định của mỗi lời gọi và của tín hiệu sẵn sàng (ms). */
export const DEFAULT_RPC_TIMEOUT_MS = 5000;

/** Tuỳ chọn của client RPC. */
export interface RpcClientOptions<M extends RpcMethodMap = RpcMethodMap> {
  /** Hạn cho mỗi lời gọi và cho tín hiệu sẵn sàng, mặc định `DEFAULT_RPC_TIMEOUT_MS`. */
  readonly timeoutMs?: number;
  /**
   * Hạn riêng của vài phương thức (ms), thay `timeoutMs`. Chỉ dành cho việc dài có lý do (nạp model); mọi hạn vẫn
   * hữu hạn. Phương thức không có ở đây dùng `timeoutMs`.
   */
  readonly methodTimeoutMs?: Readonly<Partial<Record<keyof M & string, number>>>;
}

/** Client RPC kèm lời hứa `ready` (worker đã chạy và cùng phiên bản hợp đồng). */
export type ReadyRpcClient<M extends RpcMethodMap, E extends RpcEventMap> = RpcClient<M, E> & {
  readonly ready: Promise<RpcReadyPayload>;
};

export function createRpcClient<M extends RpcMethodMap, E extends RpcEventMap>(
  endpoint: Endpoint,
  options: RpcClientOptions<M> = {},
): ReadyRpcClient<M, E> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const perMethod: Readonly<Partial<Record<string, number>>> = options.methodTimeoutMs ?? {};
  const limitOf = (method: string): number => {
    const ms = perMethod[method];
    return ms !== undefined && Number.isFinite(ms) && ms > 0 ? ms : timeoutMs;
  };
  const pending = new Map<number, Pending>();
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  let nextId = 1;
  let disposed = false;

  let settleReady: { resolve(p: RpcReadyPayload): void; reject(e: RpcError): void } | undefined;
  const ready = new Promise<RpcReadyPayload>((resolve, reject) => {
    settleReady = { resolve, reject };
  });
  const readyTimer = setTimeout(() => {
    settleReady?.reject(new RpcError('runtime.worker_failed', 'Worker không báo sẵn sàng', true));
  }, timeoutMs);

  const onMessage = (event: MessageEvent): void => {
    const data: unknown = event.data;
    if (typeof data !== 'object' || data === null) return;
    const d = data as Record<string, unknown>;
    if (typeof d['event'] === 'string') {
      if (d['event'] === RPC_READY_EVENT) {
        clearTimeout(readyTimer);
        const payload = d['payload'] as RpcReadyPayload;
        if (payload.contractsVersion === CONTRACTS_VERSION) settleReady?.resolve(payload);
        else
          settleReady?.reject(
            new RpcError(
              'runtime.version_mismatch',
              `Worker dùng hợp đồng v${payload.contractsVersion}, Platform dùng v${CONTRACTS_VERSION}`,
            ),
          );
        return;
      }
      for (const h of handlers.get(d['event']) ?? []) h(d['payload']);
      return;
    }
    if (typeof d['id'] !== 'number') return;
    const p = pending.get(d['id']);
    if (p === undefined) return;
    pending.delete(d['id']);
    clearTimeout(p.timer);
    if (d['ok'] === true) p.resolve(d['result']);
    else p.reject(RpcError.from(d['error'] as ContractError));
  };

  endpoint.addEventListener('message', onMessage);
  endpoint.start?.();

  return {
    ready,
    call(method, params, transfer) {
      if (disposed) {
        return Promise.reject(new RpcError('runtime.worker_failed', 'Client RPC đã đóng'));
      }
      const id = nextId++;
      const limit = limitOf(method);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(
            new RpcError('runtime.rpc_timeout', `Hết giờ chờ ${method} sau ${limit} ms`, true, {
              method,
              timeoutMs: limit,
            }),
          );
        }, limit);
        pending.set(id, { resolve: resolve, reject, timer });
        endpoint.postMessage({ id, method, params }, transfer ? [...transfer] : []);
      });
    },
    on(event, handler) {
      let set = handlers.get(event);
      if (set === undefined) {
        set = new Set();
        handlers.set(event, set);
      }
      const h = handler as (payload: unknown) => void;
      set.add(h);
      return () => set.delete(h);
    },
    dispose() {
      disposed = true;
      clearTimeout(readyTimer);
      endpoint.removeEventListener('message', onMessage);
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(new RpcError('runtime.worker_failed', 'Client RPC đã đóng'));
      }
      pending.clear();
    },
  };
}
