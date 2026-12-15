// SPDX-License-Identifier: Apache-2.0
// T0.5 (phần infra): lớp giả cài đủ interface thì biên dịch được; thiếu phương thức thì tsc báo lỗi.
// Các dòng @ts-expect-error được `pnpm typecheck` kiểm; nếu lỗi kiểu biến mất thì typecheck đỏ.
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  CONTRACTS_VERSION,
  ERROR_DOMAINS,
  RPC_READY_EVENT,
  type ContractError,
  type ErrorCode,
  type ErrorCodeOf,
  type MethodMapOf,
  type RpcClient,
  type RpcEmitter,
  type RpcEvent,
  type RpcHandlers,
  type RpcOutbound,
  type RpcRequest,
  type RpcResponse,
} from '../index.ts';

interface DemoApi {
  ping(): Promise<'pong'>;
  move(p: { joint: string; deg: number }): Promise<{ accepted: boolean }>;
  stop(): void;
}
type DemoMethods = MethodMapOf<DemoApi>;
type DemoEvents = { tick: { hz: number } };

class FakeClient implements RpcClient<DemoMethods, DemoEvents> {
  call<K extends keyof DemoMethods>(
    _method: K,
    _params: DemoMethods[K]['params'],
  ): Promise<DemoMethods[K]['result']> {
    return Promise.reject(new Error('fake'));
  }
  on<K extends keyof DemoEvents>(
    _event: K,
    _handler: (payload: DemoEvents[K]) => void,
  ): () => void {
    return () => undefined;
  }
  dispose(): void {}
}

// @ts-expect-error thiếu dispose()
class MissingDispose implements RpcClient<DemoMethods, DemoEvents> {
  call(): Promise<never> {
    return Promise.reject(new Error('fake'));
  }
  on(): () => void {
    return () => undefined;
  }
}

class FakeEmitter implements RpcEmitter<DemoEvents> {
  readonly sent: RpcEvent<DemoEvents>[] = [];
  emit<K extends keyof DemoEvents>(event: K, payload: DemoEvents[K]): void {
    this.sent.push({ event, payload });
  }
}

// @ts-expect-error thiếu emit()
class MissingEmit implements RpcEmitter<DemoEvents> {}

describe('contracts/infra', () => {
  it('rpc.methodmap: bảng phương thức sinh đúng từ interface', () => {
    expectTypeOf<DemoMethods['ping']['params']>().toEqualTypeOf<undefined>();
    expectTypeOf<DemoMethods['ping']['result']>().toEqualTypeOf<'pong'>();
    expectTypeOf<DemoMethods['move']['params']>().toEqualTypeOf<{ joint: string; deg: number }>();
    expectTypeOf<DemoMethods['stop']['result']>().toEqualTypeOf<void>();
  });

  it('rpc.envelope: yêu cầu là union theo method, params khớp method', () => {
    const ok: RpcRequest<DemoMethods> = {
      id: 1,
      method: 'move',
      params: { joint: 'gripper', deg: 3 },
    };
    // @ts-expect-error params của ping phải là undefined
    const bad: RpcRequest<DemoMethods> = { id: 2, method: 'ping', params: { joint: 'x', deg: 0 } };
    const res: RpcResponse<DemoMethods, 'move'> = { id: 1, ok: true, result: { accepted: true } };
    const fail: RpcResponse<DemoMethods> = {
      id: 1,
      ok: false,
      error: { code: 'runtime.busy', message: 'busy' },
    };
    const ready: RpcOutbound<DemoMethods, DemoEvents> = {
      event: RPC_READY_EVENT,
      payload: { contractsVersion: CONTRACTS_VERSION },
    };
    expect([ok, bad, res, fail, ready]).toHaveLength(5);
  });

  it('rpc.type-not-interface: bảng sự kiện và phương thức phải khai bằng type', () => {
    interface EventsAsInterface {
      tick: { hz: number };
    }
    type EventsAsType = { tick: { hz: number } };
    interface MethodsAsInterface {
      ping: { params: undefined; result: 'pong' };
    }
    type MethodsAsType = { ping: { params: undefined; result: 'pong' } };
    // @ts-expect-error interface không thoả RpcEventMap (TS2344)
    type BadEvents = RpcEvent<EventsAsInterface>;
    // @ts-expect-error interface không thoả RpcMethodMap (TS2344)
    type BadMethods = RpcRequest<MethodsAsInterface>;
    expectTypeOf<RpcEvent<EventsAsType>>().toEqualTypeOf<{
      readonly event: 'tick';
      readonly payload: { hz: number };
    }>();
    expectTypeOf<RpcRequest<MethodsAsType>['method']>().toEqualTypeOf<'ping'>();
    expectTypeOf<BadEvents | BadMethods>().not.toBeNever();
  });

  it('rpc.handlers: thiếu một handler là lỗi kiểu', () => {
    const handlers: RpcHandlers<DemoMethods> = {
      ping: () => 'pong' as const,
      move: async () => Promise.resolve({ accepted: true }),
      stop: () => undefined,
    };
    // @ts-expect-error thiếu handler stop
    const partial: RpcHandlers<DemoMethods> = {
      ping: () => 'pong' as const,
      move: () => ({ accepted: false }),
    };
    expect(Object.keys(handlers)).toEqual(['ping', 'move', 'stop']);
    expect(Object.keys(partial)).toHaveLength(2);
  });

  it('errors.code: mã lỗi phải có miền hợp lệ', () => {
    const code: ErrorCode = 'bus.timeout';
    const busOnly: ErrorCodeOf<'bus'> = 'bus.checksum';
    // @ts-expect-error miền không tồn tại
    const unknown: ErrorCode = 'network.down';
    // @ts-expect-error mã thiếu miền
    const bare: ErrorCode = 'timeout';
    const err: ContractError = { code, message: 'no reply', retryable: true, detail: { id: 7 } };
    expect([busOnly, unknown, bare, err.code]).toHaveLength(4);
    expect(ERROR_DOMAINS).toEqual([
      'bus',
      'hal',
      'runtime',
      'camera',
      'dataset',
      'hub',
      'train',
      'policy',
    ]);
  });

  it('fakes: lớp giả cài đủ interface dùng được', async () => {
    const emitter = new FakeEmitter();
    emitter.emit('tick', { hz: 30 });
    expect(emitter.sent).toEqual([{ event: 'tick', payload: { hz: 30 } }]);
    await expect(new FakeClient().call('ping', undefined)).rejects.toThrow('fake');
    expect([MissingDispose, MissingEmit]).toHaveLength(2);
    expect(CONTRACTS_VERSION).toBe(2);
  });
});
