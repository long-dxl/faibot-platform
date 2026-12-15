// SPDX-License-Identifier: Apache-2.0
// Mặt chung của Worker, DedicatedWorkerGlobalScope và MessagePort mà RPC cần.

/** Một đầu kênh postMessage. */
export interface Endpoint {
  postMessage(message: unknown, transfer: Transferable[]): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  start?: () => void;
}
