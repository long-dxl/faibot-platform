// SPDX-License-Identifier: Apache-2.0
// C5 record (PLAN 3.7 mục 1) của FakeRuntime: máy trạng thái closed → ready → recording →
// saving, `SessionState` teleop ↔ record, mã lỗi đã chốt, bỏ episode khi runtime rời teleop.
import { describe, expect, it } from 'vitest';
import { FakeRuntime } from './fake-runtime.ts';
import type { RecordStatus } from './record.ts';
import { datasetFiles, MIN_FREE_BYTES, validRepoId } from './fake-record.ts';
import type { ControlEvents } from './session.ts';
import { SO101_MAP } from './joint-map.ts';

type Ev = { [K in keyof ControlEvents]: [K, ControlEvents[K]] }[keyof ControlEvents];

function rig(free = 5 * 1024 ** 3) {
  let now = 1000;
  const intervals: { ms: number; fn: () => void; last: number }[] = [];
  const pending: { due: number; fn: () => void }[] = [];
  const events: Ev[] = [];
  const timers = {
    now: () => now,
    every: (ms: number, fn: () => void) => {
      const it = { ms, fn, last: now };
      intervals.push(it);
      return () => void intervals.splice(intervals.indexOf(it), 1);
    },
    after: (ms: number, fn: () => void) => void pending.push({ due: now + ms, fn }),
  };
  const fake = { now: () => now, every: () => () => undefined };
  const api = new FakeRuntime((e, p) => events.push([e, p] as Ev), fake, {
    timers,
    storageOf: () => Promise.resolve({ usage: 0, quota: free, persisted: false }),
  });
  const rt = api;
  const advance = async (ms: number) => {
    now += ms;
    for (const p of pending.splice(0).filter((x) => x.due <= now)) p.fn();
    for (const it of intervals) {
      if (now - it.last < it.ms) continue;
      it.last = now;
      it.fn();
    }
    await new Promise((r) => setTimeout(r, 0));
  };
  const records = () =>
    events.filter((e): e is ['runtime.record', RecordStatus] => e[0] === 'runtime.record');
  const states = () =>
    events.filter((e) => e[0] === 'runtime.state').map((e) => (e[1] as { state: string }).state);
  return { api, rt: () => rt, advance, events, records, states };
}

async function arms(api: ReturnType<typeof rig>['api']) {
  for (const role of ['leader', 'follower'] as const) {
    await api.connect({ role, type: `so101_${role}`, buses: { main: { kind: 'fake' } } });
    await api.simPresetCalibration(role);
  }
}

async function teleop(api: ReturnType<typeof rig>['api']) {
  await arms(api);
  await api.startTeleop({ map: SO101_MAP, fps: 30 });
}

const REQ = { repoId: 'lab-robot/gap-khoi', fps: 30, cameras: [] };

describe('FakeRuntime: C5 record', () => {
  it('ghi một episode: ready → recording → saving → ready, record ↔ teleop', async () => {
    const r = rig();
    await teleop(r.api);
    const st = await r.api.openDataset({
      ...REQ,
      cameras: [{ name: 'up', width: 640, height: 480, fps: 30 }],
    });
    expect(st).toMatchObject({ phase: 'ready', repoId: REQ.repoId, episodes: 0 });
    expect(await r.api.startRecord({ task: 'gắp khối' })).toEqual({ episodeIndex: 0 });
    expect(await r.api.getState()).toBe('record');
    expect(r.states().at(-1)).toBe('record');
    await r.advance(2000);
    const mid = r.records().at(-1)![1];
    expect(mid.phase).toBe('recording');
    expect(mid.frames).toBe(60);
    const done = r.api.stopRecord();
    expect(r.states().at(-1)).toBe('teleop');
    expect(r.records().at(-1)![1].phase).toBe('saving');
    await r.advance(500);
    expect(await done).toEqual({ index: 0, frames: 60 });
    const after = r.records().at(-1)![1];
    expect(after).toMatchObject({ phase: 'ready', episodes: 1, totalFrames: 60 });
    expect(after.storage?.usageBytes).toBeGreaterThan(60 * 9000);
    const h = await r.api.finalizeDataset();
    expect(h).toEqual({
      repoId: REQ.repoId,
      totalEpisodes: 1,
      totalFrames: 60,
      files: datasetFiles(['up']),
    });
    expect(r.records().at(-1)![1].phase).toBe('closed');
  });

  it('bỏ episode: không ghi gì, về teleop; gọi thừa không lỗi', async () => {
    const r = rig();
    await teleop(r.api);
    await r.api.openDataset(REQ);
    await r.api.startRecord({ task: 'x' });
    await r.advance(1000);
    await r.api.discardEpisode();
    await r.api.discardEpisode();
    expect(await r.api.getState()).toBe('teleop');
    expect(r.records().at(-1)![1]).toMatchObject({ phase: 'ready', episodes: 0, totalFrames: 0 });
    expect(await r.api.startRecord({ task: 'x' })).toEqual({ episodeIndex: 0 });
  });

  it('mất kết nối giữa lúc ghi: bỏ episode, lý do là lỗi của runtime', async () => {
    const r = rig();
    await teleop(r.api);
    await r.api.openDataset(REQ);
    await r.api.startRecord({ task: 'x' });
    await r.api.simFault({ role: 'follower', fault: 'disconnect' });
    const st = r.records().at(-1)![1];
    expect(st.phase).toBe('ready');
    expect(st.error?.code).toBe('bus.disconnected');
    expect(r.states().at(-1)).toBe('fault');
  });

  it('dừng khẩn giữa lúc ghi: bỏ episode với runtime.estop', async () => {
    const r = rig();
    await teleop(r.api);
    await r.api.openDataset(REQ);
    await r.api.startRecord({ task: 'x' });
    void r.api.estop();
    expect(r.records().at(-1)![1].error?.code).toBe('runtime.estop');
  });

  it('stop() lúc đang ghi chốt episode (lưu nền) rồi về idle', async () => {
    const r = rig();
    await teleop(r.api);
    await r.api.openDataset(REQ);
    await r.api.startRecord({ task: 'x' });
    await r.advance(1000);
    await r.api.stop();
    expect(await r.api.getState()).toBe('idle');
    await r.advance(500);
    expect(r.records().at(-1)![1]).toMatchObject({ phase: 'ready', episodes: 1 });
  });

  it('mã lỗi đã chốt', async () => {
    const r = rig();
    await expect(r.api.startRecord({ task: 'x' })).rejects.toMatchObject({
      code: 'runtime.invalid_state',
    });
    // Chưa kết nối follower: như runtime, `runtime.invalid_state` kèm `detail.role`.
    await expect(r.api.openDataset(REQ)).rejects.toMatchObject({
      code: 'runtime.invalid_state',
      detail: { role: 'follower' },
    });
    await arms(r.api);
    await expect(r.api.openDataset({ ...REQ, repoId: 'khong-co-gach' })).rejects.toMatchObject({
      code: 'runtime.invalid_argument',
    });
    await r.api.openDataset(REQ);
    // Chưa teleop: không ghi được.
    await expect(r.api.startRecord({ task: 'x' })).rejects.toMatchObject({
      code: 'runtime.invalid_state',
    });
    await r.api.startTeleop({ map: SO101_MAP, fps: 30 });
    await expect(r.api.startRecord({ task: '  ' })).rejects.toMatchObject({
      code: 'runtime.invalid_argument',
    });
    await r.api.startRecord({ task: 'x' });
    await expect(r.api.finalizeDataset()).rejects.toMatchObject({ code: 'runtime.invalid_state' });
    const saving = r.api.stopRecord();
    await expect(r.api.startRecord({ task: 'x' })).rejects.toMatchObject({ code: 'runtime.busy' });
    await expect(r.api.finalizeDataset()).rejects.toMatchObject({ code: 'runtime.busy' });
    await r.advance(500);
    await saving;
    await expect(r.api.openDataset({ ...REQ, repoId: 'a/b' })).rejects.toMatchObject({
      code: 'runtime.invalid_state',
    });
  });

  it('fps dataset lệch fps teleop: runtime.invalid_argument kèm datasetFps, sessionFps', async () => {
    const r = rig();
    await teleop(r.api);
    await r.api.openDataset({ ...REQ, fps: 15 });
    await expect(r.api.startRecord({ task: 'x' })).rejects.toMatchObject({
      code: 'runtime.invalid_argument',
      detail: { datasetFps: 15, sessionFps: 30 },
    });
  });

  it('hết chỗ lưu: dataset.quota trước khi mở episode', async () => {
    const r = rig(MIN_FREE_BYTES - 1);
    await teleop(r.api);
    await r.api.openDataset(REQ);
    await expect(r.api.startRecord({ task: 'x' })).rejects.toMatchObject({ code: 'dataset.quota' });
    expect(await r.api.getState()).toBe('teleop');
  });

  it('repoId theo dạng namespace/tên', () => {
    expect(validRepoId('lab/so101_gap-khoi.v2')).toBe(true);
    for (const bad of ['', 'a', '/a', 'a/', 'a/b/c', 'a/b c', 'a/..x', 'a/b.git', 'a/-b']) {
      expect(validRepoId(bad), bad).toBe(false);
    }
  });
});

describe('FakeRecord: ghi tiếp và khôi phục (C5 resume, RecordStatus.recovery)', () => {
  it('kho đã có episode: không resume thì dataset.state exists; resume thì ghi tiếp sau episode đã có', async () => {
    const r = rig();
    await teleop(r.api);
    r.api.datasetStore.seedDataset(REQ.repoId, {
      fps: REQ.fps,
      cameras: [],
      episodes: 3,
      totalFrames: 90,
      lostEpisode: 3,
    });
    await expect(r.api.openDataset(REQ)).rejects.toMatchObject({
      code: 'dataset.state',
      detail: { reason: 'exists' },
    });
    const st = await r.api.openDataset({ ...REQ, resume: true });
    expect(st).toMatchObject({ phase: 'ready', episodes: 3, totalFrames: 90 });
    expect(st.recovery).toMatchObject({ state: 'recovered', episodes: 3, lostEpisode: 3 });
    expect(await r.api.startRecord({ task: 'x' })).toEqual({ episodeIndex: 3 });
  });

  it('resume với fps hoặc camera khác: dataset.meta_invalid resume_mismatch', async () => {
    const r = rig();
    await teleop(r.api);
    r.api.datasetStore.seedDataset(REQ.repoId, {
      fps: 15,
      cameras: [],
      episodes: 1,
      totalFrames: 10,
    });
    await expect(r.api.openDataset({ ...REQ, resume: true })).rejects.toMatchObject({
      code: 'dataset.meta_invalid',
      detail: { reason: 'resume_mismatch' },
    });
    expect((await r.api.getRecord()).phase).toBe('closed');
  });

  it('tab khác giữ khoá: dataset.state locked, không mở', async () => {
    const r = rig();
    await teleop(r.api);
    r.api.datasetStore.lockDataset(REQ.repoId, true);
    await expect(r.api.openDataset(REQ)).rejects.toMatchObject({
      code: 'dataset.state',
      detail: { reason: 'locked' },
    });
    r.api.datasetStore.lockDataset(REQ.repoId, false);
    const st = await r.api.openDataset(REQ);
    expect(st.recovery).toBeUndefined();
  });

  it('chốt rồi mở lại cùng tên: phải resume; recovery báo clean', async () => {
    const r = rig();
    await teleop(r.api);
    await r.api.openDataset(REQ);
    await r.api.startRecord({ task: 'x' });
    await r.advance(1000);
    const saving = r.api.stopRecord();
    await r.advance(500);
    await saving;
    await r.api.finalizeDataset();
    await expect(r.api.openDataset(REQ)).rejects.toMatchObject({ code: 'dataset.state' });
    const st = await r.api.openDataset({ ...REQ, resume: true });
    expect(st.recovery).toMatchObject({ state: 'clean', episodes: 1, lostEpisode: null });
  });
});
