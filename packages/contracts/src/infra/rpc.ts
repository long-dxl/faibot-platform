// SPDX-License-Identifier: Apache-2.0
// C6. Phong bì RPC có kiểu giữa main thread và worker (postMessage).
// Yêu cầu: { id, method, params }. Trả lời: { id, ok, result | error }. Sự kiện một chiều: { event, payload }.
import type { ContractError } from './errors.ts';

/** Phiên bản hợp đồng; tăng khi có thay đổi phá vỡ ở bất kỳ file nào trong gói. Lịch sử: README của gói. */
export const CONTRACTS_VERSION = 2;

/** Tên sự kiện worker gửi đầu tiên sau khi sẵn sàng, kèm `RpcReadyPayload`. */
export const RPC_READY_EVENT = 'rpc.ready';

/** Mã định danh yêu cầu, do bên gọi cấp, duy nhất trong một kênh. */
export type RpcId = number;

/** Bảng phương thức của một kênh: tên → kiểu tham số và kết quả. */
export type RpcMethodMap = Record<string, { readonly params: unknown; readonly result: unknown }>;

/** Bảng sự kiện một chiều của một kênh: tên → kiểu payload. */
export type RpcEventMap = Record<string, unknown>;

/** Tên phương thức của một bảng. */
export type RpcMethod<M extends RpcMethodMap> = keyof M & string;

/** Yêu cầu gửi sang bên kia; là union theo tên phương thức nên `params` khớp đúng `method`. */
export type RpcRequest<M extends RpcMethodMap> = {
  readonly [K in RpcMethod<M>]: {
    readonly id: RpcId;
    readonly method: K;
    readonly params: M[K]['params'];
  };
}[RpcMethod<M>];

/** Trả lời thành công. */
export interface RpcSuccess<R> {
  readonly id: RpcId;
  readonly ok: true;
  readonly result: R;
}

/** Trả lời thất bại; lỗi luôn có mã theo C7. */
export interface RpcFailure {
  readonly id: RpcId;
  readonly ok: false;
  readonly error: ContractError;
}

/** Trả lời cho một phương thức cụ thể. */
export type RpcResponse<M extends RpcMethodMap, K extends RpcMethod<M> = RpcMethod<M>> =
  RpcSuccess<M[K]['result']> | RpcFailure;

/** Sự kiện một chiều; là union theo tên sự kiện. */
export type RpcEvent<E extends RpcEventMap> = {
  readonly [K in keyof E & string]: { readonly event: K; readonly payload: E[K] };
}[keyof E & string];

/** Payload của sự kiện `rpc.ready`; bên nhận so `contractsVersion` với `CONTRACTS_VERSION` của mình. */
export interface RpcReadyPayload {
  readonly contractsVersion: number;
}

/** Thông điệp từ bên gọi (thường là main thread) sang bên phục vụ. */
export type RpcInbound<M extends RpcMethodMap> = RpcRequest<M>;

/** Thông điệp từ bên phục vụ (thường là worker) về bên gọi. */
export type RpcOutbound<M extends RpcMethodMap, E extends RpcEventMap> =
  | RpcResponse<M>
  | RpcEvent<E>
  | { readonly event: typeof RPC_READY_EVENT; readonly payload: RpcReadyPayload };

/** Tham số RPC suy ra từ một phương thức: không có đối số thì là `undefined`, có thì là đối số đầu. */
export type ParamsOf<F> = F extends (...args: infer A) => unknown
  ? A extends readonly []
    ? undefined
    : A[0]
  : never;

/** Kết quả RPC suy ra từ một phương thức (bỏ lớp Promise). */
export type ResultOf<F> = F extends (...args: never[]) => infer R ? Awaited<R> : never;

/** Sinh bảng phương thức từ một interface API (ví dụ `RuntimeApi`), để RPC luôn khớp interface. */
export type MethodMapOf<Api> = {
  readonly [K in keyof Api & string as Api[K] extends (...args: never[]) => unknown ? K : never]: {
    readonly params: ParamsOf<Api[K]>;
    readonly result: ResultOf<Api[K]>;
  };
};

/** Phía gọi: mỗi phương thức trả Promise; `transfer` dùng cho `VideoFrame`, `ArrayBuffer` cần chuyển không copy. */
export interface RpcClient<M extends RpcMethodMap, E extends RpcEventMap> {
  call<K extends RpcMethod<M>>(
    method: K,
    params: M[K]['params'],
    transfer?: readonly Transferable[],
  ): Promise<M[K]['result']>;
  on<K extends keyof E & string>(event: K, handler: (payload: E[K]) => void): () => void;
  dispose(): void;
}

/** Phía phục vụ: một hàm xử lý cho mỗi phương thức. */
export type RpcHandlers<M extends RpcMethodMap> = {
  readonly [K in RpcMethod<M>]: (
    params: M[K]['params'],
  ) => M[K]['result'] | Promise<M[K]['result']>;
};

/** Phía phục vụ: phát sự kiện một chiều về bên gọi. */
export interface RpcEmitter<E extends RpcEventMap> {
  emit<K extends keyof E & string>(
    event: K,
    payload: E[K],
    transfer?: readonly Transferable[],
  ): void;
}
