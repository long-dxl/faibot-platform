// SPDX-License-Identifier: Apache-2.0
// Bảng handler RPC của control.worker: đúng 5 khoá rollout C5 (`RuntimeRolloutApi`, PLAN 3.12 mục 1), mỗi khoá trỏ
// vào phần rollout của runtime; runtime chưa có phần rollout thì nạp và chạy bị từ chối, không chạm thiết bị.
import type { RuntimeRolloutApi } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import { DEVICE_KEYS, ROLLOUT_KEYS, deviceOf, handlersOf, rolloutOf } from './control-host.ts';
import { RpcError } from './rpc-error.ts';
import type { BaseControlApi } from './session.ts';

/** Runtime giả: mọi phương thức ghi tên vào `calls`. */
function recording(calls: string[], extra: readonly string[] = []): BaseControlApi {
  return new Proxy({} as BaseControlApi, {
    get: (_t, key) =>
      typeof key === 'string' && (extra.length === 0 || extra.includes(key) || !isRollout(key))
        ? (..._a: unknown[]) => {
            calls.push(key);
            return Promise.resolve(key);
          }
        : undefined,
  });
}
const isRollout = (k: string): boolean => (ROLLOUT_KEYS as readonly string[]).includes(k);

describe('handlersOf: khoá rollout', () => {
  it('đúng 5 khoá rollout, theo thứ tự hợp đồng', () => {
    expect([...ROLLOUT_KEYS]).toEqual([
      'loadPolicy',
      'unloadPolicy',
      'getPolicy',
      'startRollout',
      'getRollout',
    ]);
  });

  it('5 khoá rollout của bảng handler gọi đúng phần rollout, không gọi runtime gốc', async () => {
    const base: string[] = [];
    const roll: string[] = [];
    const rollout = Object.fromEntries(
      ROLLOUT_KEYS.map((k) => [
        k,
        () => {
          roll.push(k);
          return Promise.resolve(k);
        },
      ]),
    ) as unknown as RuntimeRolloutApi;
    const h = handlersOf(recording(base), rollout) as unknown as Record<
      string,
      (p?: unknown) => Promise<unknown>
    >;
    const inTable = Object.keys(h).filter(isRollout);
    expect(inTable.sort()).toEqual([...ROLLOUT_KEYS].sort());
    for (const k of ROLLOUT_KEYS) expect(await h[k]!({})).toBe(k);
    expect(roll).toEqual([...ROLLOUT_KEYS]);
    expect(base).toEqual([]);
  });

  it('dừng và dừng khẩn vẫn đi thẳng runtime (không qua phần rollout)', async () => {
    const base: string[] = [];
    const h = handlersOf(recording(base), rolloutOf({}));
    await h.stop(undefined);
    await h.estop(undefined);
    expect(base).toEqual(['stop', 'estop']);
  });
});

describe('rolloutOf', () => {
  it('runtime có đủ 5 phương thức thì dùng chúng', async () => {
    const calls: string[] = [];
    const r = rolloutOf(recording(calls, ROLLOUT_KEYS));
    await r.getPolicy();
    expect(calls).toEqual(['getPolicy']);
  });

  it('runtime thiếu phần rollout: nạp và chạy bị từ chối bằng policy.not_loaded', async () => {
    const r = rolloutOf({});
    await expect(r.loadPolicy({ repo: 'a/b', revision: 'c'.repeat(40) })).rejects.toBeInstanceOf(
      RpcError,
    );
    await expect(r.startRollout({})).rejects.toMatchObject({ code: 'policy.not_loaded' });
    expect((await r.getPolicy()).phase).toBe('empty');
    expect(await r.getRollout()).toBeNull();
  });
});

/** Runtime chỉ có `simFault` (không có phần thiết bị). */
function plain(calls: string[]): BaseControlApi {
  return {
    simFault: () => (calls.push('simFault'), Promise.resolve()),
  } as unknown as BaseControlApi;
}

describe('handlersOf: phần thiết bị (C5 RuntimeDeviceApi) và lỗi giả theo thiết bị', () => {
  it('runtime chưa có phần thiết bị: describeArm/getDeviceCalibration null, hai lệnh còn lại invalid_argument', async () => {
    const calls: string[] = [];
    const h = handlersOf(plain(calls));
    expect(await h.describeArm('follower')).toBeNull();
    expect(await h.getDeviceCalibration('follower')).toBeNull();
    await expect(h.finishDeviceCalibration('follower')).rejects.toMatchObject({
      code: 'runtime.invalid_argument',
      detail: { field: 'calibration' },
    });
    await expect(
      h.useDeviceCalibration({
        role: 'follower',
        calibration: { format: 'f', robotType: 't', servos: {} },
      }),
    ).rejects.toMatchObject({ code: 'runtime.invalid_argument' });
    expect(calls).toEqual([]);
  });

  it('runtime có đủ 4 hàm: gọi thẳng', async () => {
    const calls: string[] = [];
    const api = Object.assign(plain(calls), {
      describeArm: () => (calls.push('describeArm'), Promise.resolve(null)),
      finishDeviceCalibration: () => (calls.push('finish'), Promise.resolve({} as never)),
      useDeviceCalibration: () => (calls.push('use'), Promise.resolve()),
      getDeviceCalibration: () => (calls.push('get'), Promise.resolve(null)),
    });
    expect([...DEVICE_KEYS]).toHaveLength(4);
    const d = deviceOf(api);
    await d.describeArm('leader');
    await d.getDeviceCalibration('leader');
    expect(calls).toEqual(['describeArm', 'get']);
  });

  it('lỗi giả lệch cặp: runtime thật bị từ chối, lỗi thường đi thẳng', async () => {
    const calls: string[] = [];
    const h = handlersOf(plain(calls));
    await expect(h.simFault({ role: 'follower', fault: 'pair_mismatch' })).rejects.toBeInstanceOf(
      RpcError,
    );
    expect(calls).toEqual([]);
    await h.simFault({ role: 'follower', fault: 'overheat' });
    expect(calls).toEqual(['simFault']);
  });
});
