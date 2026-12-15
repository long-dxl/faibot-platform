// SPDX-License-Identifier: Apache-2.0
// Worker lỗi: trạng thái `failed` giữ nguyên qua các lần render (lấy kho), chỉ khởi động lại khi bấm Thử lại.
import { describe, expect, it } from 'vitest';
import type { ControlClient } from './control-client.ts';
import { RpcError } from './rpc-error.ts';
import { Studio } from './studio.ts';
import { lazyStudio, restartStudio } from './studio-boot.ts';

function failingClient(): ControlClient {
  const ready: Promise<never> = Promise.reject(
    new RpcError('runtime.worker_failed', 'không tải được worker'),
  );
  return {
    ready,
    on: () => () => undefined,
    call: () => Promise.reject(new RpcError('runtime.worker_failed', 'chưa có worker')),
    dispose: () => undefined,
  };
}

const okClient = (): ControlClient =>
  ({
    ready: Promise.resolve({ contractsVersion: 1 }),
    on: () => () => undefined,
    call: (m: string) => Promise.resolve(m === 'getState' ? 'idle' : undefined),
    dispose: () => undefined,
  }) as unknown as ControlClient;

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('lazyStudio', () => {
  it('khởi động một lần; worker lỗi thì lấy kho lại (như mỗi lần render) không xoá trạng thái lỗi', async () => {
    let starts = 0;
    const get = lazyStudio(
      () =>
        new Studio(
          () => {
            starts++;
            return { client: failingClient(), dispose: () => undefined };
          },
          undefined,
          null,
        ),
    );
    const s = get();
    await tick();
    expect(s.getSnapshot().worker).toBe('failed');
    expect(s.getSnapshot().error?.code).toBe('runtime.worker_failed');
    for (let i = 0; i < 5; i++) expect(get()).toBe(s);
    await tick();
    expect(starts).toBe(1);
    expect(s.getSnapshot().worker).toBe('failed');
  });
});

describe('restartStudio', () => {
  it('Thử lại: báo người nghe ngay (đang khởi động), rồi sẵn sàng khi worker mới chạy', async () => {
    let n = 0;
    const s = new Studio(
      () => ({ client: n++ === 0 ? failingClient() : okClient(), dispose: () => undefined }),
      undefined,
      null,
    );
    s.start();
    await tick();
    expect(s.getSnapshot().worker).toBe('failed');
    const seen: string[] = [];
    s.subscribe(() => seen.push(s.getSnapshot().worker));
    restartStudio(s);
    expect(seen[0]).toBe('loading');
    await tick();
    expect(s.getSnapshot().worker).toBe('ready');
    expect(s.getSnapshot().error).toBeNull();
  });

  it('worker không lỗi: không làm gì', async () => {
    let n = 0;
    const s = new Studio(
      () => {
        n++;
        return { client: okClient(), dispose: () => undefined };
      },
      undefined,
      null,
    );
    s.start();
    await tick();
    restartStudio(s);
    expect(n).toBe(1);
  });

  it('khởi động lỗi đồng bộ: giữ failed, không xoá lỗi', () => {
    const s = new Studio(
      () => {
        throw new RpcError('runtime.worker_failed', 'không tạo được worker');
      },
      undefined,
      null,
    );
    s.start();
    restartStudio(s);
    expect(s.getSnapshot().worker).toBe('failed');
    expect(s.getSnapshot().error?.code).toBe('runtime.worker_failed');
  });
});

describe('Thử lại giữ cảnh báo ngắt nguồn', () => {
  it('đang có unplugPower và estopIncomplete, worker chết, Thử lại: cảnh báo còn tới khi runtime mới báo idle', async () => {
    const handlers = new Map<string, (p: unknown) => void>();
    const live = (): ControlClient =>
      ({
        ready: Promise.resolve({ contractsVersion: 1 }),
        on: (event: string, h: (p: unknown) => void) => {
          handlers.set(event, h);
          return () => handlers.delete(event);
        },
        call: (m: string) =>
          Promise.resolve(
            m === 'getState'
              ? 'fault'
              : m === 'getArm'
                ? { role: 'follower', type: 'so101_follower', torque: false, calibrated: true }
                : undefined,
          ),
        dispose: () => undefined,
      }) as unknown as ControlClient;
    const s = new Studio(() => ({ client: live(), dispose: () => undefined }), undefined, null);
    s.start();
    await tick();
    const unplug = {
      code: 'runtime.estop_incomplete' as const,
      message: 'x',
      detail: { roles: 'follower', action: 'unplug_power' },
    };
    handlers.get('runtime.state')?.({ state: 'fault', error: unplug });
    expect(s.getSnapshot().unplugPower).toEqual(unplug);
    expect(s.getSnapshot().estopIncomplete).toEqual(unplug);

    s.workerCrashed();
    expect(s.getSnapshot().worker).toBe('failed');
    const seen: string[] = [];
    s.subscribe(() => seen.push(s.getSnapshot().worker));
    restartStudio(s);
    // start() báo người nghe ngay, không cần lời gọi phụ.
    expect(seen[0]).toBe('loading');
    expect(s.getSnapshot().unplugPower).toEqual(unplug);
    expect(s.getSnapshot().estopIncomplete).toEqual(unplug);
    await tick();
    expect(s.getSnapshot().worker).toBe('ready');
    expect(s.getSnapshot().unplugPower).toEqual(unplug);
    expect(s.getSnapshot().estopIncomplete).toEqual(unplug);
    // Chỉ hết khi runtime mới báo trạng thái đã tắt (estopped hoặc idle).
    // Chỉ hết khi dừng khẩn của runtime mới xác nhận tay đang được cảnh báo (follower nối lại, torque tắt).
    handlers.get('runtime.state')?.({ state: 'estopped' });
    await tick();
    expect(s.getSnapshot().unplugPower).toBeNull();
    expect(s.getSnapshot().estopIncomplete).toBeNull();
  });

  it('worker chết khi đang có cảnh báo, Thử lại, Dừng khẩn khi chưa nối tay nào: cảnh báo còn', async () => {
    const handlers = new Map<string, (p: unknown) => void>();
    // Runtime mới không nối tay nào: getArm trả null cho mọi vai.
    const bare = (): ControlClient =>
      ({
        ready: Promise.resolve({ contractsVersion: 1 }),
        on: (event: string, h: (p: unknown) => void) => {
          handlers.set(event, h);
          return () => handlers.delete(event);
        },
        call: (m: string) =>
          Promise.resolve(m === 'getState' ? 'idle' : m === 'getArm' ? null : undefined),
        dispose: () => undefined,
      }) as unknown as ControlClient;
    const s = new Studio(
      () => ({ client: bare(), dispose: () => undefined }),
      undefined,
      null,
      null,
    );
    s.start();
    await tick();
    const incomplete = {
      code: 'runtime.estop_incomplete' as const,
      message: 'x',
      detail: { roles: 'follower', action: 'unplug_power' },
    };
    handlers.get('runtime.state')?.({ state: 'fault', error: incomplete });
    expect(s.getSnapshot().estopIncomplete).toEqual(incomplete);

    s.workerCrashed();
    restartStudio(s);
    await tick();
    expect(s.getSnapshot().worker).toBe('ready');
    // Dừng khẩn ở runtime mới: estopped nhưng không tay nào được đọc lại torque.
    handlers.get('runtime.state')?.({ state: 'estopping' });
    handlers.get('runtime.state')?.({ state: 'estopped' });
    await tick();
    expect(s.getSnapshot().session).toBe('estopped');
    expect(s.getSnapshot().estopIncomplete).toEqual(incomplete);
    expect(s.getSnapshot().unplugPower).toEqual(incomplete);
    // Đặt lại về idle cũng không xoá.
    handlers.get('runtime.state')?.({ state: 'idle' });
    expect(s.getSnapshot().estopIncomplete).toEqual(incomplete);
  });

  // Mỗi trường hợp chỉ mang một loại cảnh báo: bỏ riêng lời gọi carry() tương ứng trong start() thì đỏ.
  const ONLY = [
    {
      field: 'estopIncomplete',
      error: { code: 'runtime.estop_incomplete', message: 'x', detail: { roles: 'follower' } },
    },
    {
      field: 'unplugPower',
      error: {
        code: 'runtime.watchdog',
        message: 'x',
        detail: { role: 'follower', action: 'unplug_power' },
      },
    },
  ] as const;
  for (const { field, error } of ONLY) {
    it(`chỉ có ${field}: worker chết, Thử lại, Dừng khẩn khi chưa nối tay nào, cảnh báo còn`, async () => {
      const handlers = new Map<string, (p: unknown) => void>();
      const bare = (): ControlClient =>
        ({
          ready: Promise.resolve({ contractsVersion: 1 }),
          on: (event: string, h: (p: unknown) => void) => {
            handlers.set(event, h);
            return () => handlers.delete(event);
          },
          call: (m: string) =>
            Promise.resolve(m === 'getState' ? 'idle' : m === 'getArm' ? null : undefined),
          dispose: () => undefined,
        }) as unknown as ControlClient;
      const s = new Studio(
        () => ({ client: bare(), dispose: () => undefined }),
        undefined,
        null,
        null,
      );
      s.start();
      await tick();
      handlers.get('runtime.state')?.({ state: 'fault', error });
      const other = field === 'estopIncomplete' ? 'unplugPower' : 'estopIncomplete';
      expect(s.getSnapshot()[field]).toEqual(error);
      expect(s.getSnapshot()[other]).toBeNull();

      s.workerCrashed();
      restartStudio(s);
      await tick();
      expect(s.getSnapshot().worker).toBe('ready');
      handlers.get('runtime.state')?.({ state: 'estopping' });
      handlers.get('runtime.state')?.({ state: 'estopped' });
      await tick();
      expect(s.getSnapshot().session).toBe('estopped');
      // Dừng khẩn không xác nhận vai nào: cảnh báo còn (có thể được thu hẹp, thêm `roles`).
      expect(s.getSnapshot()[field]).toMatchObject({ code: error.code, detail: error.detail });
      handlers.get('runtime.state')?.({ state: 'idle' });
      expect(s.getSnapshot()[field]).toMatchObject({ code: error.code, detail: error.detail });
    });
  }
});
