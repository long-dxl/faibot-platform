// SPDX-License-Identifier: Apache-2.0
// Kho Platform: gom sự kiện runtime đúng PLAN 3.5, 3.6 (UI mục 1–4): `estopping` không phải đã dừng, cảnh báo
// `runtime.estop_incomplete` giữ tới khi phiên về idle, hạn giữ theo `holdUntil`, `holdExpired` chỉ tắt đếm.
import type { ContractError, DatasetSummary, ErrorCode } from '@faibotic/contracts';
import type { DiskStorage } from '../dataset/disk.ts';
import { describe, expect, it } from 'vitest';
import type { ControlClient } from './control-client.ts';
import { errorTextOf } from '../i18n/errors.vi.ts';
import { holdOf, holdSecondsLeft } from './fault-hold.ts';
import { RpcError } from './rpc-error.ts';
import type { ControlEvents } from './session.ts';
import { Studio } from './studio.ts';

function harness(resetFails = false) {
  const handlers = new Map<string, (p: unknown) => void>();
  const client = {
    ready: Promise.resolve({ contractsVersion: 1 }),
    on: (event: string, h: (p: unknown) => void) => {
      handlers.set(event, h);
      return () => handlers.delete(event);
    },
    call: (method: string) => {
      if (method === 'getState') return Promise.resolve('idle');
      if (method === 'reset' && resetFails) {
        return Promise.reject(new RpcError('runtime.estop_incomplete', 'vẫn chưa tắt'));
      }
      return Promise.resolve(undefined);
    },
    dispose: () => undefined,
  } as unknown as ControlClient;
  const s = new Studio(() => ({ client, dispose: () => undefined }));
  s.start();
  const emit = <K extends keyof ControlEvents>(event: K, payload: ControlEvents[K]) =>
    handlers.get(event)?.(payload);
  return { s, emit };
}

const INCOMPLETE: ContractError = {
  code: 'runtime.estop_incomplete',
  message: 'x',
  detail: { roles: 'follower', action: 'unplug_power' },
};

describe('Platform: dừng khẩn và fault', () => {
  it('estopping rồi fault + estop_incomplete: cảnh báo không đóng được, reset lỗi vẫn giữ', async () => {
    const { s, emit } = harness(true);
    emit('runtime.state', { state: 'estopping' });
    expect(s.getSnapshot().session).toBe('estopping');
    emit('runtime.error', INCOMPLETE);
    emit('runtime.state', { state: 'fault', error: INCOMPLETE });
    expect(s.getSnapshot().estopIncomplete).toEqual(INCOMPLETE);
    s.dismissError();
    expect(s.getSnapshot().estopIncomplete).not.toBeNull();
    expect(await s.reset()).toBe(false);
    expect(s.getSnapshot().estopIncomplete).not.toBeNull();
    emit('runtime.state', { state: 'idle' });
    expect(s.getSnapshot().estopIncomplete).toBeNull();
  });

  it('fault mang holdUntil: đếm theo mốc; holdExpired không thay lỗi gốc', () => {
    const { s, emit } = harness();
    const err: ContractError = {
      code: 'bus.disconnected',
      message: 'x',
      detail: { holdMs: 3000, holdUntil: 50_000 },
    };
    emit('runtime.state', { state: 'fault', error: err });
    const hold = s.getSnapshot().hold!;
    expect(hold).toEqual({ until: 50_000, holdMs: 3000, expired: false });
    expect(holdSecondsLeft(hold, 47_500)).toBe(3);
    expect(holdSecondsLeft(hold, 49_001)).toBe(1);
    expect(holdSecondsLeft(hold, 60_000)).toBe(0);
    emit('runtime.error', {
      code: 'runtime.watchdog',
      message: 'hết hạn',
      detail: { holdExpired: true, holdMs: 3000 },
    });
    expect(s.getSnapshot().error?.code).toBe('bus.disconnected');
    expect(s.getSnapshot().hold?.expired).toBe(true);
    expect(holdSecondsLeft(s.getSnapshot().hold!, 0)).toBe(0);
  });

  it('unplug_power ở mọi mã: hết hạn giữ mà torque còn bật, lỗi bus của lệnh tắt; giữ tới idle', () => {
    const { s, emit } = harness();
    emit('runtime.state', {
      state: 'fault',
      error: { code: 'bus.overheat', message: 'x', detail: { holdMs: 3000, holdUntil: 1 } },
    });
    const watchdog: ContractError = {
      code: 'runtime.watchdog',
      message: 'chưa tắt được',
      detail: {
        holdExpired: true,
        holdMs: 3000,
        role: 'follower',
        torqueOn: 'unknown',
        action: 'unplug_power',
      },
    };
    emit('runtime.error', watchdog);
    expect(s.getSnapshot().error?.code).toBe('bus.overheat');
    expect(s.getSnapshot().hold?.expired).toBe(true);
    expect(s.getSnapshot().unplugPower).toEqual(watchdog);
    s.dismissError();
    expect(s.getSnapshot().unplugPower).toEqual(watchdog);
    emit('runtime.state', { state: 'idle' });
    expect(s.getSnapshot().unplugPower).toBeNull();

    const bus: ContractError = {
      code: 'bus.timeout',
      message: 'x',
      detail: { holdExpired: true, role: 'follower', torqueOn: true, action: 'unplug_power' },
    };
    emit('runtime.error', bus);
    expect(s.getSnapshot().unplugPower?.code).toBe('bus.timeout');
    // Lỗi không kèm action thì không đòi rút nguồn.
    emit('runtime.state', { state: 'idle' });
    emit('runtime.error', {
      code: 'runtime.watchdog',
      message: 'x',
      detail: { holdExpired: true },
    });
    expect(s.getSnapshot().unplugPower).toBeNull();
  });

  it('dừng khẩn huỷ đếm ngược; estopped mới báo torque tắt', async () => {
    const { s, emit } = harness();
    await Promise.resolve();
    emit('runtime.state', {
      state: 'fault',
      error: { code: 'bus.overheat', message: 'x', detail: { holdMs: 3000, holdUntil: 1 } },
    });
    emit('runtime.state', { state: 'estopping' });
    expect(s.getSnapshot().hold).toBeNull();
    emit('runtime.state', { state: 'estopped' });
    expect(s.getSnapshot().estopIncomplete).toBeNull();
  });

  it('restorePending theo runtime.state: bật khi estopped kèm cờ, giữ qua fault kèm cờ, tắt khi idle', () => {
    const { s, emit } = harness();
    expect(s.getSnapshot().restorePending).toBe(false);
    emit('runtime.state', { state: 'estopped' });
    expect(s.getSnapshot().restorePending).toBe(false);
    emit('runtime.state', { state: 'estopped', detail: { restorePending: true } });
    expect(s.getSnapshot().restorePending).toBe(true);
    emit('runtime.state', { state: 'fault', error: INCOMPLETE, detail: { restorePending: true } });
    expect(s.getSnapshot().restorePending).toBe(true);
    emit('runtime.state', { state: 'idle' });
    expect(s.getSnapshot().restorePending).toBe(false);
  });

  it('holdOf bỏ qua lỗi không có holdUntil số', () => {
    expect(holdOf({ detail: { holdMs: 3000 } })).toBeNull();
    expect(holdOf({})).toBeNull();
  });
});

describe('Platform: giảm nhịp khoá nút ghi', () => {
  const status = (phase: 'ready' | 'recording', error?: ContractError) => ({
    phase,
    t: 0,
    repoId: 'lab/a',
    episodeIndex: phase === 'recording' ? 0 : null,
    frames: 0,
    episodes: 0,
    totalFrames: 0,
    heldFrames: 0,
    reusedImages: 0,
    encodeQueue: 0,
    imageLagP95Ms: null,
    storage: null,
    ...(error ? { error } : {}),
  });
  const THROTTLED: ContractError = {
    code: 'runtime.throttled',
    message: 'x',
    detail: { kind: 'jump', valueMs: 90, limitMs: 50 },
  };

  it('studio.banner.throttled: lỗi throttled không đè lỗi nghiêm trọng đang hiện, vẫn đặt throttledAt; đè được cảnh báo', () => {
    const { s, emit } = harness();
    const WATCHDOG: ContractError = { code: 'runtime.watchdog', message: 'w' };
    emit('runtime.error', WATCHDOG);
    emit('runtime.error', THROTTLED);
    expect(s.getSnapshot().error?.code).toBe('runtime.watchdog');
    expect(s.getSnapshot().throttledAt).toBeTypeOf('number');
    // lỗi nghiêm trọng mới vẫn thay được
    emit('runtime.error', { code: 'runtime.estop', message: 'e' });
    expect(s.getSnapshot().error?.code).toBe('runtime.estop');
    s.dismissError();
    emit('runtime.error', { code: 'runtime.deadline_missed', message: 'd' });
    emit('runtime.error', THROTTLED);
    expect(s.getSnapshot().error?.code).toBe('runtime.throttled');
  });

  it('runtime.error throttled đặt throttledAt', () => {
    const { s, emit } = harness();
    expect(s.getSnapshot().throttledAt).toBeNull();
    emit('runtime.error', THROTTLED);
    expect(s.getSnapshot().throttledAt).toBeTypeOf('number');
  });

  it('episode bị bỏ vì giảm nhịp đặt throttledAt; trạng thái cũ còn mang lỗi thì không đặt lại', () => {
    const { s, emit } = harness();
    emit('runtime.record', status('ready'));
    emit('runtime.record', status('recording'));
    expect(s.getSnapshot().throttledAt).toBeNull();
    emit('runtime.record', status('ready', THROTTLED));
    const at = s.getSnapshot().throttledAt;
    expect(at).toBeTypeOf('number');
    emit('runtime.record', status('ready', THROTTLED));
    expect(s.getSnapshot().throttledAt).toBe(at);
  });
});

describe('Platform.loadPolicy: cổng policy do main trao (WP-505, PLAN 3.12 mục 1)', () => {
  function withLinks(unloadFails = false, loadError: ErrorCode | null = null) {
    const log: string[] = [];
    const client = {
      ready: Promise.resolve({ contractsVersion: 2 }),
      on: () => () => undefined,
      call: (method: string) => {
        log.push(method);
        if (method === 'getState') return Promise.resolve('idle');
        if (method === 'unloadPolicy' && unloadFails) {
          return Promise.reject(new RpcError('runtime.busy', 'đang chạy'));
        }
        if (method === 'loadPolicy')
          return loadError === null
            ? Promise.resolve({ phase: 'ready' })
            : Promise.reject(new RpcError(loadError, 'nạp lỗi'));
        return Promise.resolve(undefined);
      },
      dispose: () => undefined,
    } as unknown as ControlClient;
    let created = false;
    const policy = {
      ensure: () => {
        log.push('ensure');
        const fresh = !created;
        created = true;
        return fresh;
      },
      renew: () => log.push('renew'),
      dispose: () => {
        log.push('dispose');
        created = false;
      },
    };
    const s = new Studio(() => ({ client, policy, dispose: () => undefined }));
    s.start();
    const shown = new Set(['ensure', 'renew', 'dispose', 'unloadPolicy', 'loadPolicy']);
    return { s, log: () => log.filter((m) => shown.has(m)) };
  }
  const req = { repo: 'a/b', revision: '0123456789abcdef0123456789abcdef01234567' };

  it('nạp lần đầu: có cổng rồi mới gọi loadPolicy', async () => {
    const { s, log } = withLinks();
    expect(await s.loadPolicy(req, false)).toBe(true);
    expect(log()).toEqual(['ensure', 'loadPolicy']);
  });

  it('đổi model: gỡ, trao policy.worker và cổng mới, rồi nạp', async () => {
    const { s, log } = withLinks();
    expect(await s.loadPolicy(req, true)).toBe(true);
    expect(log()).toEqual(['unloadPolicy', 'renew', 'loadPolicy']);
  });

  it('gỡ bị từ chối (đang chạy): không đổi cổng, không nạp, lỗi hiện ở banner', async () => {
    const { s, log } = withLinks(true);
    expect(await s.loadPolicy(req, true)).toBe(false);
    expect(log()).toEqual(['unloadPolicy']);
    expect(s.getSnapshot().error?.code).toBe('runtime.busy');
  });

  it('nạp lỗi: kết thúc policy.worker vừa tạo; lần sau tạo worker mới', async () => {
    const { s, log } = withLinks(false, 'policy.load_failed');
    expect(await s.loadPolicy(req, false)).toBe(false);
    expect(log()).toEqual(['ensure', 'loadPolicy', 'dispose']);
    expect(s.getSnapshot().error?.code).toBe('policy.load_failed');
  });

  it('policy.busy: không kết thúc worker đang nạp', async () => {
    const { s, log } = withLinks(false, 'policy.busy');
    expect(await s.loadPolicy(req, false)).toBe(false);
    expect(await s.loadPolicy(req, false)).toBe(false);
    expect(log()).toEqual(['ensure', 'loadPolicy', 'ensure', 'loadPolicy']);
  });
});

describe('Platform: dataset trên máy (PLAN 3.13)', () => {
  function withDisk(
    fail: { recover?: Error; clear?: Error; contents?: Error; verify?: Error } = {},
  ) {
    const calls: string[] = [];
    const sum = (repoId: string, needsRecovery: boolean): DatasetSummary => ({
      repoId,
      fps: 30,
      robotType: 'so101_follower',
      totalEpisodes: 2,
      totalFrames: 20,
      codec: null,
      bytes: 1000,
      needsRecovery,
    });
    let list = [sum('lab/a', true), sum('lab/b', false)];
    const disk: DiskStorage = {
      list: () => {
        calls.push('list');
        return Promise.resolve(list);
      },
      preview: (id) => {
        calls.push(`preview ${id}`);
        return Promise.resolve({ kept: 2, lostEpisode: 2 });
      },
      recover: (id) => {
        calls.push(`recover ${id}`);
        if (fail.recover !== undefined) return Promise.reject(fail.recover);
        list = list.map((d) => (d.repoId === id ? { ...d, needsRecovery: false } : d));
        return Promise.resolve({
          state: 'recovered',
          episodes: 2,
          frames: 20,
          lostEpisode: 2,
          removed: ['data/chunk-000/file-002.parquet'],
        });
      },
      clear: (id) => {
        calls.push(`clear ${id}`);
        return fail.clear !== undefined ? Promise.reject(fail.clear) : Promise.resolve();
      },
      verify: (id) => {
        calls.push(`verify ${id}`);
        return fail.verify !== undefined ? Promise.reject(fail.verify) : Promise.resolve();
      },
      files: (id) => {
        calls.push(`files ${id}`);
        return Promise.resolve(['meta/info.json']);
      },
      contents: (id, paths) => {
        calls.push(`contents ${id} ${paths.join(',')}`);
        if (fail.contents !== undefined) return Promise.reject(fail.contents);
        return Promise.resolve(paths.map((path) => ({ path, content: new Blob(['{}']) })));
      },
    };
    const client = {
      ready: Promise.resolve({ contractsVersion: 2 }),
      on: () => () => undefined,
      call: (m: string, req?: { repoId?: string }) =>
        Promise.resolve(
          m === 'getState'
            ? 'idle'
            : m === 'openDataset'
              ? { phase: 'ready', repoId: req?.repoId, episode: 0, frames: 0 }
              : m === 'finalizeDataset'
                ? { repoId: 'lab/c', files: ['meta/info.json'] }
                : undefined,
        ),
      dispose: () => undefined,
    } as unknown as ControlClient;
    const s = new Studio(() => ({ client, dispose: () => undefined }), undefined, disk);
    s.start();
    return { s, calls };
  }

  it('liệt kê, xem trước không xoá, khôi phục rồi đọc lại danh sách', async () => {
    const { s, calls } = withDisk();
    await s.refreshDisk();
    expect(s.getSnapshot().disk?.map((d) => d.repoId)).toEqual(['lab/a', 'lab/b']);
    expect(await s.previewRecovery('lab/a')).toEqual({ kept: 2, lostEpisode: 2 });
    expect(calls).not.toContain('recover lab/a');
    const r = await s.recoverDataset('lab/a');
    expect(r?.lostEpisode).toBe(2);
    expect(s.getSnapshot().disk?.find((d) => d.repoId === 'lab/a')?.needsRecovery).toBe(false);
  });

  it('khôi phục bị khoá (tab khác đang ghi): lỗi dataset.state locked, không đọc lại', async () => {
    const { s } = withDisk({
      recover: Object.assign(new Error('đang khoá'), {
        code: 'dataset.state',
        detail: { reason: 'locked' },
      }),
    });
    expect(await s.recoverDataset('lab/a')).toBeNull();
    expect(s.getSnapshot().error).toMatchObject({
      code: 'dataset.state',
      detail: { reason: 'locked', action: 'recover', repoId: 'lab/a' },
    });
  });

  it('kho thiếu info.json mà không có đánh dấu: dataset.state có action recover (câu riêng), không xoá', async () => {
    const { s, calls } = withDisk({
      recover: Object.assign(new Error('không rõ trạng thái'), { code: 'dataset.state' }),
    });
    expect(await s.recoverDataset('lab/a')).toBeNull();
    expect(s.getSnapshot().error).toMatchObject({
      code: 'dataset.state',
      detail: { action: 'recover' },
    });
    expect(calls.filter((c) => c.startsWith('clear'))).toEqual([]);
  });

  it('dọn qua DatasetStorage.clear; lỗi thì giữ dòng', async () => {
    const ok = withDisk();
    await ok.s.refreshDisk();
    expect(await ok.s.clearDataset('lab/b')).toBe(true);
    expect(ok.calls).toContain('clear lab/b');
    expect(ok.s.getSnapshot().disk?.map((d) => d.repoId)).toEqual(['lab/a']);
    const bad = withDisk({ clear: new DOMException('ổ đĩa lỗi', 'InvalidStateError') });
    await bad.s.refreshDisk();
    expect(await bad.s.clearDataset('lab/b')).toBe(false);
    expect(bad.s.getSnapshot().error?.code).toBe('dataset.io');
    expect(bad.s.getSnapshot().disk?.map((d) => d.repoId)).toEqual(['lab/a', 'lab/b']);
  });

  it('mở dataset trùng tên một dataset trên máy (phiên trước): từ chối, không gọi runtime', async () => {
    const { s } = withDisk();
    await s.refreshDisk();
    expect(await s.openDataset('lab/b', 30, [])).toBe(false);
    expect(s.getSnapshot().error).toMatchObject({ code: 'dataset.meta_invalid' });
  });

  async function finalized(fail: { contents?: Error; verify?: Error } = {}) {
    const d = withDisk(fail);
    expect(await d.s.openDataset('lab/c', 30, [])).toBe(true);
    expect(await d.s.finalizeDataset()).toBeDefined();
    return d;
  }
  const upload = (s: Studio) =>
    s.getSnapshot().recordLog.datasets.find((x) => x.repoId === 'lab/c')?.upload;

  it('tải lên: đọc file từ kho, gửi qua uploader, tiến độ rồi done', async () => {
    const { s, calls } = await finalized();
    const seen: string[] = [];
    const pcts: number[] = [];
    await s.uploadDataset('lab/c', async (repoId, files, onPct) => {
      seen.push(repoId, ...files.map((f) => f.path));
      onPct(40);
      pcts.push((upload(s) as { pct: number }).pct);
      await Promise.resolve();
      return { visibility: 'private' };
    });
    expect(calls).toContain('contents lab/c meta/info.json');
    expect(seen).toEqual(['lab/c', 'meta/info.json']);
    expect(pcts).toEqual([40]);
    expect(upload(s)).toEqual({ state: 'done', visibility: 'private' });
  });

  it('tải lên lỗi Hub: trạng thái error kèm mã hub, banner; bấm lại thì gửi lại', async () => {
    const { s } = await finalized();
    await s.uploadDataset('lab/c', () =>
      Promise.reject(
        Object.assign(new Error('403'), {
          code: 'hub.forbidden_namespace',
          detail: { status: 403 },
        }),
      ),
    );
    expect(upload(s)).toMatchObject({ state: 'error', error: { code: 'hub.forbidden_namespace' } });
    expect(s.getSnapshot().error).toMatchObject({
      code: 'hub.forbidden_namespace',
      detail: { status: 403 },
    });
    await s.uploadDataset('lab/c', () => Promise.reject(new TypeError('Failed to fetch')));
    expect(upload(s)).toMatchObject({ state: 'error', error: { code: 'hub.network' } });
    await s.uploadDataset('lab/c', () => Promise.resolve({ visibility: null }));
    expect(upload(s)).toEqual({ state: 'done', visibility: null });
  });

  it('EC.D.1: tải lên dataset hỏng: kiểm trước, không đọc file, không gọi uploader; lỗi có đường dẫn và câu tiếng Việt', async () => {
    const path = 'data/chunk-000/file-000.parquet';
    const bad = Object.assign(new Error(`${path}: parquet hỏng (Corrupt footer)`), {
      code: 'dataset.io',
      detail: { reason: 'corrupt', path },
    });
    const { s, calls } = await finalized({ verify: bad });
    let called = false;
    await s.uploadDataset('lab/c', () => {
      called = true;
      return Promise.resolve({ visibility: null });
    });
    expect(called).toBe(false);
    expect(calls).toContain('verify lab/c');
    expect(calls.some((c) => c.startsWith('files ') || c.startsWith('contents '))).toBe(false);
    expect(upload(s)).toMatchObject({
      state: 'error',
      error: { code: 'dataset.io', detail: { reason: 'corrupt', path, action: 'upload' } },
    });
    const text = errorTextOf(s.getSnapshot().error as ContractError);
    expect(text.title).toBe('Dataset trên máy bị hỏng');
    expect(text.hint).toContain(path);
    expect(text.hint).toContain('chưa gửi file nào');
  });

  it('tải lên: kiểm dataset trước khi liệt kê file', async () => {
    const { s, calls } = await finalized();
    await s.uploadDataset('lab/c', () => Promise.resolve({ visibility: null }));
    const at = (p: string) => calls.findIndex((c) => c.startsWith(p));
    expect(at('verify lab/c')).toBeGreaterThanOrEqual(0);
    expect(at('verify lab/c')).toBeLessThan(at('files lab/c'));
  });

  it('tải lên khi đọc kho lỗi: dataset.io, không gọi uploader', async () => {
    const { s } = await finalized({ contents: new DOMException('ổ đĩa lỗi', 'NotReadableError') });
    let called = false;
    await s.uploadDataset('lab/c', () => {
      called = true;
      return Promise.resolve({ visibility: null });
    });
    expect(called).toBe(false);
    expect(upload(s)).toMatchObject({ state: 'error', error: { code: 'dataset.io' } });
  });
});
