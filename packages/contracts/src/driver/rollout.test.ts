// SPDX-License-Identifier: Apache-2.0
// C5 rollout, cổng ảnh C8 và phần thêm của C11: chỉ thêm, `RuntimeApi` và `CONTRACTS_VERSION` giữ nguyên.
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  POLICY_ERROR_CODES,
  type ImageRgb8,
  type PolicyCameraSpec,
  type PolicyConnectionEvent,
  type PolicyRuntime,
  type PolicySpec,
} from '../data/policy.ts';
import type { PolicySelfTest } from '../data/policy-link.ts';
import {
  BRIDGE_LOCAL_HOSTS,
  BRIDGE_WS_PATH,
  type BridgeHelloKey,
  type BridgeUrl,
} from '../infra/bridge.ts';
import type { ContractError } from '../infra/errors.ts';
import {
  CONTRACTS_VERSION,
  type MethodMapOf,
  type RpcClient,
  type RpcHandlers,
} from '../infra/rpc.ts';
import type {
  CameraImage,
  CameraImageReply,
  CameraImageRequest,
  CameraTakeReply,
} from '../ui/camera.ts';
import type {
  BridgeCredentials,
  PolicyLoadRequest,
  PolicySource,
  PolicyStatus,
  RemotePolicyLoadRequest,
  RolloutStatus,
  RuntimeApi,
  RuntimeEvents,
  RuntimeRemotePolicyApi,
  RuntimeRolloutApi,
  RuntimeRolloutEvents,
} from './runtime.ts';

describe('runtime.rollout (C5)', () => {
  it('chỉ thêm: RuntimeApi không có phương thức rollout, CONTRACTS_VERSION giữ 2', () => {
    expect(CONTRACTS_VERSION).toBe(2);
    type Old = keyof RuntimeApi;
    expectTypeOf<Extract<Old, keyof RuntimeRolloutApi>>().toEqualTypeOf<never>();
    expectTypeOf<Extract<keyof RuntimeEvents, keyof RuntimeRolloutEvents>>().toEqualTypeOf<never>();
  });

  it('bảng RPC ghép RuntimeApi & RuntimeRolloutApi biên dịch; chữ ký năm phương thức', () => {
    type M = MethodMapOf<RuntimeApi & RuntimeRolloutApi>;
    type E = RuntimeEvents & RuntimeRolloutEvents;
    type Client = RpcClient<M, E>;
    type R = MethodMapOf<RuntimeRolloutApi>;
    expectTypeOf<keyof R>().toEqualTypeOf<
      'loadPolicy' | 'unloadPolicy' | 'getPolicy' | 'startRollout' | 'getRollout'
    >();
    expectTypeOf<M['loadPolicy']['params']>().toEqualTypeOf<PolicyLoadRequest>();
    expectTypeOf<M['loadPolicy']['result']>().toEqualTypeOf<PolicyStatus>();
    expectTypeOf<M['unloadPolicy']['params']>().toEqualTypeOf<undefined>();
    expectTypeOf<M['getPolicy']['result']>().toEqualTypeOf<PolicyStatus>();
    expectTypeOf<M['startRollout']['params']>().toEqualTypeOf<{ readonly task?: string }>();
    expectTypeOf<M['startRollout']['result']>().toEqualTypeOf<RolloutStatus>();
    expectTypeOf<M['getRollout']['result']>().toEqualTypeOf<RolloutStatus | null>();
    // Dừng và dừng khẩn vẫn là của RuntimeApi, không có bản riêng cho rollout.
    expectTypeOf<M['estop']['params']>().toEqualTypeOf<undefined>();
    expectTypeOf<M['stop']['params']>().toEqualTypeOf<undefined>();
    expectTypeOf<Parameters<Client['on']>[0]>().toExtend<keyof E>();
    expectTypeOf<E['runtime.rollout']>().toEqualTypeOf<RolloutStatus>();
    expectTypeOf<E['runtime.policy']>().toEqualTypeOf<PolicyStatus>();
    // Bản cài chỉ có RuntimeApi vẫn phục vụ được bảng cũ.
    expectTypeOf<RpcHandlers<MethodMapOf<RuntimeApi>>>().not.toHaveProperty('loadPolicy');
  });

  it('không có token, URL hay tuỳ chọn an toàn trên RPC rollout', () => {
    expectTypeOf<keyof PolicyLoadRequest>().toEqualTypeOf<'repo' | 'revision'>();
    expectTypeOf<keyof Parameters<RuntimeRolloutApi['startRollout']>[0]>().toEqualTypeOf<'task'>();
    expectTypeOf<PolicyStatus['phase']>().toEqualTypeOf<
      'empty' | 'session' | 'warmup' | 'self_test' | 'ready' | 'failed'
    >();
    expectTypeOf<PolicyStatus['spec']>().toEqualTypeOf<PolicySpec | undefined>();
    expectTypeOf<PolicyStatus['selfTest']>().toEqualTypeOf<PolicySelfTest | undefined>();
    expectTypeOf<RolloutStatus['phase']>().toEqualTypeOf<'priming' | 'running' | 'closed'>();
    expectTypeOf<RolloutStatus['lastError']>().toEqualTypeOf<ContractError | null>();
  });
});

describe('camera.image (C8)', () => {
  it('yêu cầu theo cỡ của policy; trả lời là bản sao RGB8, không giao VideoFrame', () => {
    const cam: PolicyCameraSpec = { name: 'up', width: 640, height: 480 };
    const req: CameraImageRequest = { type: 'image', seq: 1, t: 10, cameras: [cam] };
    const image: ImageRgb8 = { width: 640, height: 480, data: new Uint8Array(640 * 480 * 3) };
    const reply: CameraImageReply = {
      type: 'images',
      seq: req.seq,
      images: { up: { image, tCaptureMs: 9 }, side: null },
    };
    expect(reply.images['up']?.image.data).toHaveLength(921600);
    expectTypeOf<CameraImageReply['images'][string]>().toEqualTypeOf<CameraImage | null>();
    expectTypeOf<CameraImage>().not.toHaveProperty('frame');
    // Không trùng `type` với cặp take/taken của recorder trên cùng một worker.
    expectTypeOf<CameraImageReply['type']>().not.toEqualTypeOf<CameraTakeReply['type']>();
  });
});

describe('policy (C11) phần thêm', () => {
  it('onConnectionChange là tuỳ chọn: bản cài cũ không đổi vẫn hợp lệ', () => {
    type Without = Omit<PolicyRuntime, 'onConnectionChange'>;
    expectTypeOf<Without>().toExtend<PolicyRuntime>();
    type L = NonNullable<PolicyRuntime['onConnectionChange']>;
    expectTypeOf<Parameters<L>[0]>().toEqualTypeOf<(e: PolicyConnectionEvent) => void>();
    expectTypeOf<ReturnType<L>>().toEqualTypeOf<() => void>();
    const lost: PolicyConnectionEvent = {
      connected: false,
      error: { code: 'policy.unauthorized', message: 'x', retryable: false },
    };
    expect(lost.connected).toBe(false);
  });

  it('có policy.unauthorized; các mã cũ giữ nguyên thứ tự', () => {
    expect(POLICY_ERROR_CODES).toContain('policy.unauthorized');
    expect(POLICY_ERROR_CODES.indexOf('policy.unauthorized')).toBe(POLICY_ERROR_CODES.length - 1);
    expect(POLICY_ERROR_CODES.indexOf('policy.disconnected')).toBe(POLICY_ERROR_CODES.length - 2);
  });
});

describe('runtime.remote-policy (C5, bridge C13)', () => {
  it('chỉ thêm: RuntimeApi, RuntimeRolloutApi và PolicyLoadRequest giữ nguyên, CONTRACTS_VERSION giữ 2', () => {
    expect(CONTRACTS_VERSION).toBe(2);
    expectTypeOf<keyof RuntimeRemotePolicyApi>().toEqualTypeOf<'loadRemotePolicy'>();
    expectTypeOf<
      Extract<keyof RuntimeApi | keyof RuntimeRolloutApi, keyof RuntimeRemotePolicyApi>
    >().toEqualTypeOf<never>();
    // Dạng cũ của yêu cầu nạp từ Hub vẫn là đúng hai trường; bridge không đi qua `loadPolicy`.
    const hub: PolicyLoadRequest = { repo: 'lab/act', revision: 'a'.repeat(40) };
    expect(Object.keys(hub)).toEqual(['repo', 'revision']);
    expectTypeOf<keyof PolicyLoadRequest>().toEqualTypeOf<'repo' | 'revision'>();
    expectTypeOf<PolicyLoadRequest>().not.toExtend<RemotePolicyLoadRequest>();
    expectTypeOf<RemotePolicyLoadRequest>().not.toExtend<PolicyLoadRequest>();
    // Bản cài chưa nối bridge vẫn phục vụ đủ bảng rollout cũ.
    type OldTable = RpcHandlers<MethodMapOf<RuntimeApi & RuntimeRolloutApi>>;
    expectTypeOf<OldTable>().not.toHaveProperty('loadRemotePolicy');
    // Trạng thái dựng theo dạng cũ (không có `source`) vẫn hợp lệ.
    const old: PolicyStatus = { phase: 'empty', t: 0, repo: null, revision: null };
    expect(old.source).toBeUndefined();
  });

  it('bảng RPC ghép ba phần biên dịch; loadRemotePolicy trả PolicyStatus', () => {
    type M = MethodMapOf<RuntimeApi & RuntimeRolloutApi & RuntimeRemotePolicyApi>;
    type Client = RpcClient<M, RuntimeEvents & RuntimeRolloutEvents>;
    expectTypeOf<M['loadRemotePolicy']['params']>().toEqualTypeOf<RemotePolicyLoadRequest>();
    expectTypeOf<M['loadRemotePolicy']['result']>().toEqualTypeOf<PolicyStatus>();
    expectTypeOf<M['loadPolicy']['params']>().toEqualTypeOf<PolicyLoadRequest>();
    expectTypeOf<M['unloadPolicy']['params']>().toEqualTypeOf<undefined>();
    expectTypeOf<M['estop']['params']>().toEqualTypeOf<undefined>();
    expectTypeOf<Parameters<Client['on']>[0]>().toExtend<
      keyof RuntimeRolloutEvents | keyof RuntimeEvents
    >();
  });

  it('yêu cầu chỉ có url và credentials; khoá không quay về trong trạng thái, sự kiện hay kết quả', () => {
    expectTypeOf<keyof RemotePolicyLoadRequest>().toEqualTypeOf<'url' | 'credentials'>();
    expectTypeOf<keyof BridgeCredentials>().toEqualTypeOf<'key'>();
    // Cùng tên trường với `hello` của C13, để bên nối chuyển thẳng.
    expectTypeOf<BridgeCredentials['key']>().toEqualTypeOf<BridgeHelloKey['key']>();
    type StatusKeys = keyof PolicyStatus;
    expectTypeOf<
      Extract<StatusKeys, 'key' | 'token' | 'credentials' | 'url'>
    >().toEqualTypeOf<never>();
    expectTypeOf<PolicySource>().toEqualTypeOf<
      { readonly kind: 'hub' } | { readonly kind: 'bridge'; readonly url: string }
    >();
    type BridgeSource = Extract<PolicySource, { kind: 'bridge' }>;
    expectTypeOf<keyof BridgeSource>().toEqualTypeOf<'kind' | 'url'>();
    expectTypeOf<PolicyStatus['source']>().toEqualTypeOf<PolicySource | undefined>();
    // Không lời gọi nào của ba phần trả khoá hay token: kết quả không có kiểu mang `key`/`token`.
    type M = MethodMapOf<RuntimeApi & RuntimeRolloutApi & RuntimeRemotePolicyApi>;
    type Results = NonNullable<M[keyof M]['result']>;
    expectTypeOf<Extract<Results, { key: unknown } | { token: unknown }>>().toEqualTypeOf<never>();
    expectTypeOf<Extract<Results, BridgeCredentials>>().toEqualTypeOf<never>();
    const ready: PolicyStatus = {
      phase: 'ready',
      t: 1,
      repo: null,
      revision: null,
      source: { kind: 'bridge', url: 'wss://bridge.lab.example.edu/ws' },
    };
    expect(JSON.stringify(ready)).not.toMatch(/key|token/);
  });

  it('BridgeUrl: wss mọi host, ws chỉ localhost và 127.0.0.1 có cổng, đúng đường dẫn /ws', () => {
    expect(BRIDGE_LOCAL_HOSTS).toEqual(['localhost', '127.0.0.1']);
    expect(BRIDGE_WS_PATH).toBe('/ws');
    expectTypeOf<'wss://bridge.lab.example.edu/ws'>().toExtend<BridgeUrl>();
    expectTypeOf<'wss://gpu-1.lab.example.edu:8443/ws'>().toExtend<BridgeUrl>();
    expectTypeOf<'ws://localhost:8765/ws'>().toExtend<BridgeUrl>();
    expectTypeOf<'ws://127.0.0.1:8765/ws'>().toExtend<BridgeUrl>();
    expectTypeOf<'ws://192.168.1.5:8765/ws'>().not.toExtend<BridgeUrl>();
    expectTypeOf<'ws://bridge.lab.example.edu/ws'>().not.toExtend<BridgeUrl>();
    expectTypeOf<'ws://localhost/ws'>().not.toExtend<BridgeUrl>();
    expectTypeOf<'ws://[::1]:8765/ws'>().not.toExtend<BridgeUrl>();
    expectTypeOf<'https://bridge.lab.example.edu/ws'>().not.toExtend<BridgeUrl>();
    expectTypeOf<'wss://bridge.lab.example.edu'>().not.toExtend<BridgeUrl>();
    expectTypeOf<'wss://bridge.lab.example.edu/ws?key=abc'>().not.toExtend<BridgeUrl>();
    expectTypeOf<'wss://bridge.lab.example.edu/ws#abc'>().not.toExtend<BridgeUrl>();
    // Chuỗi chưa kiểm không gán thẳng được: bên gọi phải qua bước kiểm rồi mới thu hẹp kiểu.
    expectTypeOf<string>().not.toExtend<BridgeUrl>();
    const req: RemotePolicyLoadRequest = {
      url: 'ws://localhost:8765/ws',
      credentials: { key: 'k'.repeat(24) },
    };
    expect(new URL(req.url).search).toBe('');
  });
});
