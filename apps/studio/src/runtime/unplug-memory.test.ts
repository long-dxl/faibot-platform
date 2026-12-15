// SPDX-License-Identifier: Apache-2.0
// Cảnh báo ngắt nguồn qua tải lại trang: lưu bản gọn, nạp lại khi Platform khởi động, chỉ xoá khi dừng khẩn xác nhận.
import type { ContractError } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import type { ControlClient } from './control-client.ts';
import { Studio, unpluggableRoles } from './studio.ts';
import {
  UNPLUG_MEMORY_KEY,
  parseWarnings,
  slimWarning,
  storageMemory,
  type UnplugMemory,
} from './unplug-memory.ts';

function memStorage() {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

const INCOMPLETE: ContractError = {
  code: 'runtime.estop_incomplete',
  message: 'chưa tắt được torque của follower; rút nguồn servo ngay',
  detail: {
    roles: 'follower',
    motors: 'follower.gripper',
    sent: true,
    action: 'unplug_power',
    disconnected: 'follower',
    cause: 'bí mật <script>',
  },
};

const tick = () => new Promise((r) => setTimeout(r, 0));

/** Tay đang nối ở runtime mới và torque đọc lại (sau dừng khẩn đã xác nhận: tắt). */
type Arms = Partial<Record<'leader' | 'follower', { torque: boolean }>>;

function rig(memory: UnplugMemory, arms: Arms = {}) {
  const handlers = new Map<string, (p: unknown) => void>();
  const client = {
    ready: Promise.resolve({ contractsVersion: 1 }),
    on: (event: string, h: (p: unknown) => void) => {
      handlers.set(event, h);
      return () => handlers.delete(event);
    },
    call: (m: string, p: unknown) => {
      if (m === 'getState') return Promise.resolve('idle');
      // Servo chưa có calibration: Platform hỏi người dùng, không gọi thêm.
      if (m === 'readCalibration') return Promise.resolve({});
      if (m === 'connect') {
        const { role } = p as { role: string };
        return Promise.resolve({ role, type: `so101_${role}`, torque: false, calibrated: true });
      }
      if (m === 'getArm') {
        const a = arms[p as 'leader' | 'follower'];
        return Promise.resolve(
          a ? { role: p, type: `so101_${String(p)}`, torque: a.torque, calibrated: true } : null,
        );
      }
      return Promise.resolve(undefined);
    },
    dispose: () => undefined,
  } as unknown as ControlClient;
  const s = new Studio(() => ({ client, dispose: () => undefined }), undefined, null, memory);
  s.start();
  const state = (p: unknown) => handlers.get('runtime.state')?.(p);
  return { s, state };
}

describe('unplug-memory', () => {
  it('chỉ giữ mã và các khoá băng báo cần; bỏ message, cause', () => {
    expect(slimWarning(INCOMPLETE)).toEqual({
      code: 'runtime.estop_incomplete',
      message: '',
      detail: {
        roles: 'follower',
        motors: 'follower.gripper',
        sent: true,
        action: 'unplug_power',
        disconnected: 'follower',
      },
    });
  });

  it('chuỗi sai dạng, mã lạ, unplugPower thiếu action: bỏ', () => {
    expect(parseWarnings(null)).toBeNull();
    expect(parseWarnings('{')).toBeNull();
    expect(parseWarnings('{"estopIncomplete":{"code":"x.y"}}')).toBeNull();
    expect(parseWarnings('{"unplugPower":{"code":"runtime.watchdog","detail":{}}}')).toBeNull();
    expect(
      parseWarnings(
        '{"estopIncomplete":{"code":"runtime.estop_incomplete","detail":{"roles":"<b>"}}}',
      )?.estopIncomplete?.detail,
    ).toEqual({});
  });
});

describe('Platform: cảnh báo ngắt nguồn qua tải lại trang', () => {
  it('lưu khi có cảnh báo; trang mới nạp lại, idle không xoá, estopped mới xoá', async () => {
    const store = memStorage();
    const a = rig(storageMemory(store));
    await tick();
    a.state({ state: 'fault', error: INCOMPLETE });
    expect(store.m.has(UNPLUG_MEMORY_KEY)).toBe(true);
    expect(store.m.get(UNPLUG_MEMORY_KEY)).not.toContain('bí mật');

    // Tải lại trang: Platform mới, runtime mới ở idle; follower đã nối lại.
    const b = rig(storageMemory(store), { follower: { torque: false } });
    expect(b.s.getSnapshot().estopIncomplete?.detail?.['disconnected']).toBe('follower');
    expect(b.s.getSnapshot().unplugPower?.code).toBe('runtime.estop_incomplete');
    await tick();
    expect(b.s.getSnapshot().worker).toBe('ready');
    // Runtime mới báo idle (ví dụ dừng teleop): chưa chứng minh servo cũ đã tắt.
    b.state({ state: 'idle' });
    expect(b.s.getSnapshot().estopIncomplete).not.toBeNull();
    expect(store.m.has(UNPLUG_MEMORY_KEY)).toBe(true);
    // Dừng khẩn xác nhận mọi tay: xoá cả bộ nhớ.
    b.state({ state: 'estopped' });
    await tick();
    expect(b.s.getSnapshot().estopIncomplete).toBeNull();
    expect(b.s.getSnapshot().unplugPower).toBeNull();
    expect(store.m.has(UNPLUG_MEMORY_KEY)).toBe(false);
    // Sau đó trở lại luật thường: cảnh báo mới, reset xong về idle thì xoá.
    b.state({ state: 'fault', error: INCOMPLETE });
    b.state({ state: 'idle' });
    expect(b.s.getSnapshot().estopIncomplete).toBeNull();
  });

  it('không có cảnh báo: không ghi gì', async () => {
    const store = memStorage();
    const a = rig(storageMemory(store));
    await tick();
    a.state({ state: 'teleop' });
    a.state({ state: 'idle' });
    expect(store.m.size).toBe(0);
  });

  it('cảnh báo trong phiên (không mang sang): reset về idle xoá như cũ', async () => {
    const store = memStorage();
    const a = rig(storageMemory(store));
    await tick();
    a.state({ state: 'fault', error: INCOMPLETE });
    a.state({ state: 'idle' });
    expect(a.s.getSnapshot().estopIncomplete).toBeNull();
    expect(store.m.size).toBe(0);
  });
});

/** Cảnh báo mang sang cho cả hai tay. */
const BOTH: ContractError = {
  code: 'runtime.estop_incomplete',
  message: '',
  detail: {
    roles: 'leader,follower',
    motors: 'leader.gripper,follower.gripper,follower.wrist_roll',
    sent: true,
    action: 'unplug_power',
    disconnected: 'leader,follower',
  },
};

function carriedRig(arms: Arms) {
  const store = memStorage();
  storageMemory(store).save({ estopIncomplete: BOTH, unplugPower: BOTH });
  const r = rig(storageMemory(store), arms);
  return { ...r, store };
}

describe('Platform: cảnh báo mang sang chỉ xoá cho vai dừng khẩn đã xác nhận', () => {
  it('dừng khẩn khi chưa nối tay nào: cảnh báo còn nguyên', async () => {
    const { s, state, store } = carriedRig({});
    await tick();
    state({ state: 'estopped' });
    await tick();
    expect(s.getSnapshot().estopIncomplete?.detail?.['roles']).toBe('leader,follower');
    expect(s.getSnapshot().unplugPower).not.toBeNull();
    expect(store.m.has(UNPLUG_MEMORY_KEY)).toBe(true);
    // Đặt lại về idle sau đó cũng không xoá.
    state({ state: 'idle' });
    expect(s.getSnapshot().estopIncomplete).not.toBeNull();
  });

  it('nối lại 1/2 tay rồi dừng khẩn: còn cảnh báo cho tay kia, thu hẹp danh sách', async () => {
    const { s, state, store } = carriedRig({ follower: { torque: false } });
    await tick();
    state({ state: 'estopped' });
    await tick();
    const e = s.getSnapshot().estopIncomplete;
    expect(e?.detail).toMatchObject({
      roles: 'leader',
      motors: 'leader.gripper',
      disconnected: 'leader',
    });
    expect(s.getSnapshot().unplugPower?.detail?.['roles']).toBe('leader');
    expect(store.m.get(UNPLUG_MEMORY_KEY)).not.toContain('follower');
    // Tay đang nối mà torque đọc lại còn bật thì chưa tính là xác nhận.
    const c = carriedRig({ follower: { torque: true }, leader: { torque: false } });
    await tick();
    c.state({ state: 'estopped' });
    await tick();
    expect(c.s.getSnapshot().estopIncomplete?.detail?.['roles']).toBe('follower');
  });

  it('nối lại đủ 2 tay rồi dừng khẩn: cảnh báo hết, bộ nhớ xoá', async () => {
    const { s, state, store } = carriedRig({
      leader: { torque: false },
      follower: { torque: false },
    });
    await tick();
    state({ state: 'estopped' });
    await tick();
    expect(s.getSnapshot().estopIncomplete).toBeNull();
    expect(s.getSnapshot().unplugPower).toBeNull();
    expect(store.m.has(UNPLUG_MEMORY_KEY)).toBe(false);
  });

  it('cảnh báo không nêu tay: phải xác nhận cả hai', async () => {
    const store = memStorage();
    storageMemory(store).save({
      estopIncomplete: null,
      unplugPower: { code: 'runtime.watchdog', message: '', detail: { action: 'unplug_power' } },
    });
    const r = rig(storageMemory(store), { follower: { torque: false } });
    await tick();
    r.state({ state: 'estopped' });
    await tick();
    expect(r.s.getSnapshot().unplugPower?.detail?.['roles']).toBe('leader');
  });
});

describe('Platform: người dùng tự xác nhận đã rút nguồn (nút "Tôi đã rút nguồn")', () => {
  it('mang sang, không tay nào trong danh sách đang nối: được xoá, bộ nhớ xoá, ghi nhật ký', async () => {
    const { s, store } = carriedRig({});
    await tick();
    expect(unpluggableRoles(s.getSnapshot())).toEqual(['leader', 'follower']);
    expect(s.confirmUnplugged()).toBe(true);
    const snap = s.getSnapshot();
    expect(snap.estopIncomplete).toBeNull();
    expect(snap.unplugPower).toBeNull();
    expect(store.m.has(UNPLUG_MEMORY_KEY)).toBe(false);
    expect(snap.safetyLog).toHaveLength(1);
    expect(snap.safetyLog[0]).toMatchObject({
      kind: 'unplug_confirmed',
      roles: ['leader', 'follower'],
      codes: ['runtime.estop_incomplete'],
    });
    expect(snap.safetyLog[0]?.at).toBeGreaterThan(0);
    // Không còn gì để xác nhận: lần bấm sau không ghi thêm.
    expect(s.confirmUnplugged()).toBe(false);
    expect(s.getSnapshot().safetyLog).toHaveLength(1);
  });

  it('sau khi xác nhận, cảnh báo mới trong phiên vẫn được dừng khẩn xoá như thường (không còn vai mang sang)', async () => {
    const { s, state } = carriedRig({});
    await tick();
    s.confirmUnplugged();
    state({ state: 'fault', error: INCOMPLETE });
    expect(s.getSnapshot().estopIncomplete).not.toBeNull();
    state({ state: 'estopped' });
    expect(s.getSnapshot().estopIncomplete).toBeNull();
  });

  it('một tay trong danh sách đang nối: không được (phải Dừng khẩn đọc lại torque)', async () => {
    const { s } = carriedRig({});
    await tick();
    await s.connect('follower', 'fake');
    expect(s.getSnapshot().arms.follower).toBeDefined();
    expect(unpluggableRoles(s.getSnapshot())).toBeNull();
    expect(s.confirmUnplugged()).toBe(false);
    expect(s.getSnapshot().estopIncomplete).not.toBeNull();
    expect(s.getSnapshot().safetyLog).toHaveLength(0);
  });

  it('tay ngoài danh sách đang nối: vẫn được', () => {
    const base = {
      worker: 'ready',
      session: 'idle',
      estopIncomplete: INCOMPLETE,
      unplugPower: null,
    } as const;
    const leader = {
      role: 'leader',
      type: 'so101_leader',
      torque: false,
      calibrated: true,
      source: 'fake',
    } as const;
    expect(unpluggableRoles({ ...base, arms: { leader } })).toEqual(['follower']);
  });

  it('không mang sang (phiên fault, estopping, worker chưa sẵn sàng) hoặc không có cảnh báo: không được', () => {
    const base = {
      worker: 'ready',
      session: 'idle',
      estopIncomplete: INCOMPLETE,
      unplugPower: null,
      arms: {},
    } as const;
    expect(unpluggableRoles(base)).toEqual(['follower']);
    for (const session of ['fault', 'estopping', 'teleop', 'calibrate'] as const) {
      expect(unpluggableRoles({ ...base, session })).toBeNull();
    }
    expect(unpluggableRoles({ ...base, worker: 'loading' })).toBeNull();
    expect(unpluggableRoles({ ...base, worker: 'failed' })).toBeNull();
    expect(unpluggableRoles({ ...base, estopIncomplete: null })).toBeNull();
  });

  it('nhật ký giữ qua Thử lại sau worker lỗi', async () => {
    const { s } = carriedRig({});
    await tick();
    s.confirmUnplugged();
    s.workerCrashed();
    s.start();
    expect(s.getSnapshot().safetyLog).toHaveLength(1);
  });
});

describe('unplug-memory: Faibot M1 20 servo', () => {
  it('giữ nguyên danh sách 20 servo follower M1 cùng 6 motor leader qua lần tải lại', () => {
    const m1 = [
      'left_pan',
      'left_shoulder',
      'left_elbow',
      'left_wrist_flex',
      'left_wrist_roll',
      'left_gripper',
      'right_pan',
      'right_shoulder',
      'right_elbow',
      'right_wrist_flex',
      'right_wrist_roll',
      'right_gripper',
      'wheel_0',
      'wheel_1',
      'wheel_2',
      'lift',
      'left_shoulder_b',
      'right_shoulder_b',
      'left_elbow_b',
      'right_elbow_b',
    ];
    const leader = [
      'shoulder_pan',
      'shoulder_lift',
      'elbow_flex',
      'wrist_flex',
      'wrist_roll',
      'gripper',
    ];
    const motors = [...m1.map((m) => `follower.${m}`), ...leader.map((m) => `leader.${m}`)].join(
      ',',
    );
    expect(motors.length).toBeGreaterThan(400);
    const e: ContractError = {
      code: 'runtime.estop_incomplete',
      message: '',
      detail: { roles: 'leader,follower', motors, action: 'unplug_power' },
    };
    expect(slimWarning(e)?.detail?.['motors']).toBe(motors);
    const back = parseWarnings(
      JSON.stringify({ estopIncomplete: slimWarning(e), unplugPower: null }),
    );
    expect(back?.estopIncomplete?.detail?.['motors']).toBe(motors);
  });
});
