// SPDX-License-Identifier: Apache-2.0
// RPC có kiểu (C6) giữa main thread và control.worker, chạy trên MessageChannel của Node.
import { CONTRACTS_VERSION, RPC_READY_EVENT, type MethodMapOf } from '@faibotic/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { serveControl } from './control-host.ts';
import { FakeRuntime } from './fake-runtime.ts';
import type { Endpoint } from './endpoint.ts';
import { createRpcClient } from './rpc-client.ts';
import { RpcError, toContractError } from './rpc-error.ts';
import { serveRpc } from './rpc-host.ts';
import type { ControlEvents, ControlMethods } from './session.ts';

const channels: MessageChannel[] = [];
function pair(): [Endpoint, Endpoint] {
  const ch = new MessageChannel();
  channels.push(ch);
  return [ch.port1, ch.port2];
}
afterEach(() => {
  for (const ch of channels.splice(0)) {
    ch.port1.close();
    ch.port2.close();
  }
});

const fakeRuntime = ({ emit }: { emit: ConstructorParameters<typeof FakeRuntime>[0] }) =>
  new FakeRuntime(emit);

describe('control.worker RPC', () => {
  it('báo sẵn sàng cùng phiên bản hợp đồng và trả SessionState = idle', async () => {
    const [main, worker] = pair();
    const client = createRpcClient<ControlMethods, ControlEvents>(main);
    serveControl(worker, fakeRuntime);
    await expect(client.ready).resolves.toEqual({ contractsVersion: CONTRACTS_VERSION });
    await expect(client.call('getState', undefined)).resolves.toBe('idle');
    client.dispose();
  });

  it('phát sự kiện một chiều tới đúng handler', async () => {
    const [main, worker] = pair();
    const client = createRpcClient<ControlMethods, ControlEvents>(main);
    const host = serveControl(worker, fakeRuntime);
    await client.ready;
    const got = new Promise((resolve) => client.on('runtime.state', resolve));
    host.emit('runtime.state', { state: 'estopped' });
    await expect(got).resolves.toEqual({ state: 'estopped' });
    client.dispose();
  });
});

interface DemoApi {
  fail(): Promise<void>;
  slow(): Promise<number>;
}
type DemoMethods = MethodMapOf<DemoApi>;

describe('RPC lỗi', () => {
  it('lỗi của handler về tới bên gọi dưới dạng RpcError có mã', async () => {
    const [main, worker] = pair();
    const client = createRpcClient<DemoMethods, Record<string, never>>(main);
    serveRpc<DemoMethods, Record<string, never>>(worker, {
      fail: () => {
        throw new RpcError('bus.timeout', 'servo 3 không trả lời', true);
      },
      slow: () => new Promise<number>(() => undefined),
    });
    const err = await client.call('fail', undefined).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RpcError);
    expect(err).toMatchObject({ code: 'bus.timeout', retryable: true });
    client.dispose();
  });

  it('phương thức lạ trả runtime.unknown_method', async () => {
    const [main, worker] = pair();
    const client = createRpcClient<ControlMethods, ControlEvents>(main);
    serveRpc(worker, {});
    const err = await client.call('getState', undefined).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'runtime.unknown_method' });
    client.dispose();
  });

  it('hết giờ trả runtime.rpc_timeout', async () => {
    const [main, worker] = pair();
    const client = createRpcClient<DemoMethods, Record<string, never>>(main, { timeoutMs: 50 });
    serveRpc<DemoMethods, Record<string, never>>(worker, {
      fail: () => Promise.resolve(),
      slow: () => new Promise<number>(() => undefined),
    });
    await expect(client.call('slow', undefined)).rejects.toMatchObject({
      code: 'runtime.rpc_timeout',
    });
    client.dispose();
  });

  it('worker khác phiên bản hợp đồng thì ready bị từ chối', async () => {
    const [main, worker] = pair();
    const client = createRpcClient<ControlMethods, ControlEvents>(main);
    worker.start?.();
    worker.postMessage(
      { event: RPC_READY_EVENT, payload: { contractsVersion: CONTRACTS_VERSION + 1 } },
      [],
    );
    await expect(client.ready).rejects.toMatchObject({ code: 'runtime.version_mismatch' });
    client.dispose();
  });

  it('worker im lặng thì ready bị từ chối với runtime.worker_failed', async () => {
    const [main] = pair();
    const client = createRpcClient<ControlMethods, ControlEvents>(main, { timeoutMs: 30 });
    await expect(client.ready).rejects.toMatchObject({ code: 'runtime.worker_failed' });
    client.dispose();
  });
});

describe('toContractError giữ mã lỗi của runtime thật', () => {
  it('lỗi có code C7 (BusError) giữ mã và detail; RuntimeFailure lấy error bên trong; lỗi lạ thành handler_failed', () => {
    const bus = Object.assign(new Error('servo không trả lời'), {
      code: 'bus.timeout',
      detail: { missing: '1' },
    });
    expect(toContractError(bus)).toEqual({
      code: 'bus.timeout',
      message: 'servo không trả lời',
      retryable: false,
      detail: { missing: '1' },
    });
    const rf = Object.assign(new Error('x'), {
      error: { code: 'hal.torque_on', message: 'đang giữ lực', detail: { role: 'leader' } },
    });
    expect(toContractError(rf)).toMatchObject({
      code: 'hal.torque_on',
      detail: { role: 'leader' },
    });
    expect(toContractError(Object.assign(new Error('y'), { code: 'ENOENT' }))).toMatchObject({
      code: 'runtime.handler_failed',
    });
  });
});
