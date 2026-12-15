// SPDX-License-Identifier: Apache-2.0
// WP-209: phiên record qua cổng ghi (C5 record, PLAN 3.7 điểm 1) với recorder giả sau cổng. Phần runtime của
// T3.11 (b, c, e, f, g), cộng thứ tự mốc tick trước IO bus, nhịp `runtime.record`, bảng chuyển trạng thái.
import type { ContractError, RecordLinkToRecorder } from '@faibotic/contracts';
import { RECORD_HELD } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import { MAX_HELD_RUN, Runtime, VirtualClock, toContractError } from '../src/index.ts';
import { createRecordLinkPair, FakeRecorder } from '../src/testing/index.ts';
import { lerobotDatasetMeta } from '../src/worker/meta.ts';
import { createSo101Plugin } from '@faibotic/hal';
import { connectArm, harness, MAP, MOTORS, rng, type FakeArmOptions } from './fakes.ts';

function humanTrajectory(t: number): Record<string, number> {
  return Object.fromEntries(
    MOTORS.map((m, i) => [
      `${m}.pos`,
      m === 'gripper' ? 50 + 30 * Math.sin(t / 900 + i) : 60 * Math.sin(t / 1300 + i),
    ]),
  );
}

async function setup(
  o: { leader?: Partial<FakeArmOptions>; follower?: Partial<FakeArmOptions>; link?: boolean } = {},
) {
  const clock = new VirtualClock();
  const link = createRecordLinkPair();
  const sentToRecorder: { t: number; type: RecordLinkToRecorder['type']; tick?: number }[] = [];
  const post = link.runtime.postMessage.bind(link.runtime);
  link.runtime.postMessage = (m, transfer) => {
    sentToRecorder.push({ t: clock.now(), type: m.type, ...('tick' in m ? { tick: m.tick } : {}) });
    post(m, transfer);
  };
  const h = harness(clock, {
    leader: { trajectory: humanTrajectory, ...o.leader },
    ...(o.follower ? { follower: o.follower } : {}),
    ...(o.link === false ? {} : { recordLink: link.runtime }),
  });
  const rt = new Runtime(h.deps);
  const recorder = new FakeRecorder({ clock, port: link.recorder });
  await connectArm(clock, rt, h, 'leader');
  await connectArm(clock, rt, h, 'follower');
  return { clock, rt, recorder, sentToRecorder, ...h };
}

type S = Awaited<ReturnType<typeof setup>>;

async function rejects(s: S, p: Promise<unknown>): Promise<ContractError> {
  try {
    await s.clock.drive(p);
  } catch (e) {
    return toContractError(e);
  }
  throw new Error('không bị từ chối');
}

async function openAndTeleop(s: S) {
  await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
  await s.clock.drive(s.rt.openDataset({ repoId: 'lab/demo', fps: 30, cameras: [] }));
}

const stateSeq = (s: S) => s.events['runtime.state'].map((e) => e.payload.state);

describe('C5 record: bảng chuyển trạng thái', () => {
  it('startRecord chỉ từ teleop; idle → invalid_state; chưa openDataset → invalid_state', async () => {
    const s = await setup();
    await s.clock.drive(s.rt.openDataset({ repoId: 'lab/demo', fps: 30, cameras: [] }));
    expect((await rejects(s, s.rt.startRecord({ task: 'x' }))).code).toBe('runtime.invalid_state');
    expect(await s.rt.getState()).toBe('idle');
    await s.clock.drive(s.rt.finalizeDataset());
    await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    expect((await rejects(s, s.rt.startRecord({ task: 'x' }))).code).toBe('runtime.invalid_state');
    expect(await s.rt.getState()).toBe('teleop');
    await s.clock.drive(s.rt.stop());
  });

  it('openDataset: không resume gửi resume = false; mở hai lần → invalid_state; không có recorder → recorder_unavailable', async () => {
    const s = await setup();
    const st = await s.clock.drive(s.rt.openDataset({ repoId: 'lab/demo', fps: 30, cameras: [] }));
    expect(st).toMatchObject({ phase: 'ready', repoId: 'lab/demo', episodes: 0, frames: 0 });
    expect(st.recovery).toBeUndefined();
    expect(s.recorder.opens).toEqual([{ resume: false }]);
    expect(
      (await rejects(s, s.rt.openDataset({ repoId: 'lab/demo', fps: 30, cameras: [] }))).code,
    ).toBe('runtime.invalid_state');
    s.recorder.close();

    const n = await setup({ link: false });
    expect(
      (await rejects(n, n.rt.openDataset({ repoId: 'lab/demo', fps: 30, cameras: [] }))).code,
    ).toBe('runtime.recorder_unavailable');
  });

  it('openDataset khi follower chưa kết nối → invalid_state, detail.role = follower; không gửi open', async () => {
    const s = await setup();
    await s.clock.drive(s.rt.disconnect('follower'));
    const sentBefore = s.sentToRecorder.length;
    const err = await rejects(s, s.rt.openDataset({ repoId: 'lab/demo', fps: 30, cameras: [] }));
    expect(err.code).toBe('runtime.invalid_state');
    expect(err.detail).toMatchObject({ role: 'follower' });
    expect(s.sentToRecorder.slice(sentBefore).some((m) => m.type === 'open')).toBe(false);
    expect((await s.rt.getRecord()).phase).toBe('closed');
    s.recorder.close();
  });

  it('recorder không xác nhận open trong 5 s → recorder_unavailable', async () => {
    const s = await setup();
    s.recorder.silent = true;
    const t0 = s.clock.now();
    const e = await rejects(s, s.rt.openDataset({ repoId: 'lab/demo', fps: 30, cameras: [] }));
    expect(e.code).toBe('runtime.recorder_unavailable');
    expect(s.clock.now() - t0).toBeGreaterThanOrEqual(5000);
    expect((await s.rt.getRecord()).phase).toBe('closed');
  });

  it('fps lệch phiên → invalid_argument; đang saving → busy; meta theo lerobot-record', async () => {
    const s = await setup();
    await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    await s.clock.drive(
      s.rt.openDataset({
        repoId: 'lab/demo',
        fps: 25,
        cameras: [{ name: 'up', width: 640, height: 480, fps: 30 }],
      }),
    );
    expect((await rejects(s, s.rt.startRecord({ task: 'x' }))).code).toBe(
      'runtime.invalid_argument',
    );
    await s.clock.drive(s.rt.finalizeDataset());
    await s.clock.drive(s.rt.openDataset({ repoId: 'lab/demo', fps: 30, cameras: [] }));
    await s.clock.drive(s.rt.startRecord({ task: 'x' }));
    await s.clock.runFor(300);
    const saving = s.rt.stopRecord();
    // promise chưa xong (recorder lưu 50 ms) nhưng phiên đã về teleop
    await s.clock.runFor(1);
    expect(await s.rt.getState()).toBe('teleop');
    expect((await s.rt.getRecord()).phase).toBe('saving');
    expect((await rejects(s, s.rt.startRecord({ task: 'y' }))).code).toBe('runtime.busy');
    expect((await rejects(s, s.rt.finalizeDataset())).code).toBe('runtime.busy');
    const ep = await s.clock.drive(saving);
    expect(ep.index).toBe(0);
    await s.clock.drive(s.rt.stop());
    s.recorder.close();
  });

  it('meta: thứ tự action, observation.state, observation.images.<cam>; SO-101 → robot_type so_follower', () => {
    const meta = lerobotDatasetMeta({
      repoId: 'lab/demo',
      fps: 30,
      follower: createSo101Plugin('follower'),
      cameras: [
        { name: 'up', width: 640, height: 480, fps: 30 },
        { name: 'side', width: 320, height: 240, fps: 30 },
      ],
    });
    expect(meta.robotType).toBe('so_follower');
    expect(Object.keys(meta.features)).toEqual([
      'action',
      'observation.state',
      'observation.images.up',
      'observation.images.side',
    ]);
    expect(meta.features['action']).toEqual({
      dtype: 'float32',
      shape: [6],
      names: MOTORS.map((m) => `${m}.pos`),
    });
    expect(meta.features['observation.images.side']).toEqual({
      dtype: 'video',
      shape: [240, 320, 3],
      names: ['height', 'width', 'channels'],
    });
  });
});

describe('C5 record: mỗi tick một mẫu (T3.11 phần runtime)', () => {
  it('3 episode: số mẫu = số tick giữa startRecord và stopRecord, tick liền nhau', async () => {
    const s = await setup();
    const post = s.sentToRecorder;
    await openAndTeleop(s);
    const results = [];
    for (let k = 0; k < 3; k++) {
      const { episodeIndex } = await s.clock.drive(s.rt.startRecord({ task: `task ${k}` }));
      expect(episodeIndex).toBe(k);
      const from = post.length;
      await s.clock.runFor(2000 + 500 * k);
      results.push(await s.clock.drive(s.rt.stopRecord()));
      const ticks = post.slice(from).filter((m) => m.type === 'tick');
      const ep = s.recorder.episodes[k]!;
      expect(ep.samples.length).toBe(results[k]!.frames);
      expect(ep.joinErrors).toBe(0);
      // mỗi mốc tick có đúng một mẫu, trừ mốc cuối nếu dừng giữa tick
      expect(ep.ticks.length - ep.samples.length).toBeLessThanOrEqual(1);
      expect(ticks.length).toBe(ep.ticks.length);
      for (let i = 1; i < ep.samples.length; i++) {
        expect(ep.samples[i]!.tick).toBe(ep.samples[i - 1]!.tick + 1);
      }
      expect(ep.samples.length).toBeGreaterThanOrEqual(
        Math.floor(((2000 + 500 * k) * 30) / 1000) - 1,
      );
      expect(ep.samples.every((x) => x.state.length === 6 && x.action.length === 6)).toBe(true);
      expect(ep.samples.every((x) => x.held === 0)).toBe(true);
    }
    expect(results.map((r) => r.index)).toEqual([0, 1, 2]);
    // thứ tự gửi: open, rồi mỗi episode begin … tick/sample … end
    const types = post.map((m) => m.type);
    expect(types[0]).toBe('open');
    expect(types.filter((t) => t === 'episode.begin')).toHaveLength(3);
    expect(types.filter((t) => t === 'episode.end')).toHaveLength(3);
    const st = await s.rt.getRecord();
    expect(st).toMatchObject({ phase: 'ready', episodes: 3, frames: 0, episodeIndex: null });
    expect(st.totalFrames).toBe(results.reduce((n, r) => n + r.frames, 0));
    const handle = await s.clock.drive(s.rt.finalizeDataset());
    expect(handle).toMatchObject({ repoId: 'lab/demo', totalEpisodes: 3 });
    expect((await s.rt.getRecord()).phase).toBe('closed');
    await s.clock.drive(s.rt.stop());
  });

  it('mốc tick gửi trước mọi lần đọc bus của tick', async () => {
    const s = await setup();
    const seq: string[] = [];
    const post = s.sentToRecorder;
    const origPush = post.push.bind(post);
    post.push = (...items) => {
      for (const i of items) if (i.type === 'tick') seq.push(`tick${i.tick}`);
      return origPush(...items);
    };
    for (const arm of [s.leader, s.follower]) {
      const read = arm.readState.bind(arm);
      arm.readState = () => {
        seq.push('read');
        return read();
      };
    }
    await openAndTeleop(s);
    await s.clock.drive(s.rt.startRecord({ task: 't' }));
    seq.length = 0;
    await s.clock.runFor(1000);
    await s.clock.drive(s.rt.stopRecord());
    // mẫu: tickN read read tickN+1 read read …
    const firstTick = seq.findIndex((x) => x.startsWith('tick'));
    const body = seq.slice(firstTick);
    let ticks = 0;
    for (let i = 0; i < body.length; i++) {
      if (body[i]!.startsWith('tick')) {
        ticks++;
        expect(body[i + 1]).toBe('read');
        expect(body[i + 2]).toBe('read');
      }
    }
    expect(ticks).toBeGreaterThan(25);
    s.recorder.close();
    await s.clock.drive(s.rt.stop());
  });

  it('T3.11b 2% gói mất: đủ mẫu, heldFrames = số mẫu có held; 4 tick liền thiếu số đọc → bỏ episode (dataset.realtime gap)', async () => {
    const s = await setup({
      leader: { lossRate: 0.02, seed: 5 },
      follower: { lossRate: 0.02, seed: 6 },
    });
    await openAndTeleop(s);
    await s.clock.drive(s.rt.startRecord({ task: 't' }));
    await s.clock.runFor(20_000);
    const live = await s.rt.getRecord();
    const ep0 = await s.clock.drive(s.rt.stopRecord());
    const samples = s.recorder.episodes[0]!.samples;
    const held = samples.filter((x) => x.held !== 0).length;
    console.info(
      `T3.11b: ${samples.length} mẫu, ${held} mẫu held (state ${samples.filter((x) => x.held & RECORD_HELD.STATE).length}, action ${samples.filter((x) => x.held & RECORD_HELD.ACTION).length})`,
    );
    expect(ep0.frames).toBe(samples.length);
    expect(samples.length).toBeGreaterThanOrEqual(599);
    expect(held).toBeGreaterThan(0);
    expect(live.heldFrames).toBeLessThanOrEqual(held);
    expect(live.heldFrames).toBeGreaterThan(0);
    for (let i = 1; i < samples.length; i++) {
      expect(samples[i]!.tick).toBe(samples[i - 1]!.tick + 1);
    }
    // mẫu held dùng lại state trước: bằng đúng mẫu liền trước
    for (let i = 1; i < samples.length; i++) {
      if (samples[i]!.held & RECORD_HELD.STATE) {
        expect([...samples[i]!.state]).toEqual([...samples[i - 1]!.state]);
      }
    }

    // 4 tick liền mất số đọc follower
    await s.clock.drive(s.rt.startRecord({ task: 't2' }));
    await s.clock.runFor(500);
    const sentBefore = s.follower.sent.length;
    s.follower.dropNext = MAX_HELD_RUN + 1;
    await s.clock.runFor(400);
    expect(await s.rt.getState()).toBe('teleop');
    const d = s.recorder.discarded.at(-1)!;
    expect(d.reason?.code).toBe('dataset.realtime');
    expect(d.reason?.detail?.['kind']).toBe('gap');
    expect(d.episode.samples.slice(-MAX_HELD_RUN).every((x) => x.held & RECORD_HELD.STATE)).toBe(
      true,
    );
    expect((await s.rt.getRecord()).error?.code).toBe('dataset.realtime');
    // teleop vẫn chạy tiếp, episode đã chốt còn nguyên
    await s.clock.runFor(1000);
    expect(s.follower.sent.length - sentBefore).toBeGreaterThan(35);
    expect(s.recorder.episodes).toHaveLength(1);
    // episode kế tiếp dùng lại chỉ số vừa bỏ
    expect((await s.clock.drive(s.rt.startRecord({ task: 't3' }))).episodeIndex).toBe(1);
    await s.clock.drive(s.rt.stop());
    s.recorder.close();
  });

  it('T3.11c bóp nhịp lúc record: bỏ episode, về teleop kèm runtime.throttled, episode trước còn nguyên', async () => {
    const s = await setup();
    await openAndTeleop(s);
    await s.clock.drive(s.rt.startRecord({ task: 'a' }));
    await s.clock.runFor(1000);
    await s.clock.drive(s.rt.stopRecord());
    await s.clock.drive(s.rt.startRecord({ task: 'b' }));
    await s.clock.runFor(1000);
    // hai tick cách nhau quá 3 chu kỳ (100 ms) nhưng chưa tới hạn watchdog (200 ms)
    s.clock.stall(120);
    await s.clock.runFor(1000);
    expect(s.recorder.discarded.map((d) => d.reason?.code)).toEqual(['runtime.throttled']);
    expect(s.recorder.episodes).toHaveLength(1);
    const st = s.events['runtime.state'].at(-1)!.payload;
    expect(st.state).toBe('teleop');
    expect(st.error?.code).toBe('runtime.throttled');
    expect(
      s.events['runtime.record'].some((e) => e.payload.error?.code === 'runtime.throttled'),
    ).toBe(true);
    expect(s.events['runtime.error'].map((e) => e.payload.code)).toEqual(['runtime.throttled']);
    expect(st.error?.detail?.['kind']).toBe('jump');
    await s.clock.drive(s.rt.stop());
    s.recorder.close();
  });

  it('T2.2 jitter vượt ngưỡng lúc record: bỏ episode bằng runtime.throttled, không còn mẫu sau đó', async () => {
    const s = await setup();
    await openAndTeleop(s);
    await s.clock.drive(s.rt.startRecord({ task: 'a' }));
    await s.clock.runFor(5000);
    const r = rng(8);
    s.clock.setTimerLatency(() => r() * 25);
    await s.clock.runFor(3000);
    s.clock.setTimerLatency(undefined);
    expect(s.recorder.discarded.map((d) => d.reason?.code)).toEqual(['runtime.throttled']);
    const at = s.events['runtime.record'].find((e) => e.payload.error)!.t;
    const ep = s.recorder.discarded[0]!.episode;
    expect(ep.samples.every((x) => x.t - s.clock.timeOrigin <= at)).toBe(true);
    s.recorder.close();
    await s.clock.drive(s.rt.estop());
  });

  it('T2.2 máy ngủ 1 s lúc record: bỏ episode ngay, watchdog giữ vị trí', async () => {
    const s = await setup();
    await openAndTeleop(s);
    await s.clock.drive(s.rt.startRecord({ task: 'a' }));
    await s.clock.runFor(1000);
    s.clock.stall(1000);
    await s.clock.runFor(200);
    expect(s.recorder.discarded.map((d) => d.reason?.code)).toEqual(['runtime.throttled']);
    expect(s.recorder.episodes).toEqual([]);
    expect(await s.rt.getState()).toBe('fault');
    expect(s.events['runtime.error'].map((e) => e.payload.code)).toEqual([
      'runtime.throttled',
      'runtime.watchdog',
    ]);
    s.recorder.close();
  });

  it('T3.11e discardEpisode: không lưu gì, episode kế tiếp nhận đúng chỉ số vừa bỏ; gọi thừa không lỗi', async () => {
    const s = await setup();
    await openAndTeleop(s);
    await s.clock.drive(s.rt.discardEpisode());
    await s.clock.drive(s.rt.startRecord({ task: 'a' }));
    await s.clock.runFor(700);
    await s.clock.drive(s.rt.discardEpisode());
    expect(await s.rt.getState()).toBe('teleop');
    expect(s.recorder.episodes).toEqual([]);
    expect(s.recorder.discarded).toHaveLength(1);
    expect(s.recorder.discarded[0]!.reason).toBeUndefined();
    await s.clock.drive(s.rt.discardEpisode());
    expect((await s.clock.drive(s.rt.startRecord({ task: 'b' }))).episodeIndex).toBe(0);
    await s.clock.runFor(300);
    expect((await s.clock.drive(s.rt.stopRecord())).index).toBe(0);
    await s.clock.drive(s.rt.stop());
    s.recorder.close();
  });

  it('T3.11f dừng khẩn lúc record: bỏ episode (runtime.estop)', async () => {
    const s = await setup();
    await openAndTeleop(s);
    await s.clock.drive(s.rt.startRecord({ task: 'a' }));
    await s.clock.runFor(500);
    await s.clock.drive(s.rt.estop());
    expect(await s.rt.getState()).toBe('estopped');
    expect(s.recorder.discarded.map((d) => d.reason?.code)).toEqual(['runtime.estop']);
    await s.clock.runFor(200);
    expect(s.recorder.episodes).toEqual([]);
    // không còn mẫu nào sau khi bỏ
    const n = s.recorder.discarded[0]!.episode.samples.length;
    await s.clock.runFor(500);
    expect(s.recorder.discarded[0]!.episode.samples.length).toBe(n);
    s.recorder.close();
  });

  it('T3.11f fault lúc record (rút USB follower): bỏ episode với lỗi của fault', async () => {
    const s = await setup();
    await openAndTeleop(s);
    await s.clock.drive(s.rt.startRecord({ task: 'a' }));
    await s.clock.runFor(500);
    s.follower.unplug('error');
    await s.clock.runFor(300);
    expect(await s.rt.getState()).toBe('fault');
    expect(s.recorder.discarded.map((d) => d.reason?.code)).toEqual(['bus.disconnected']);
    expect(s.recorder.episodes).toEqual([]);
    s.recorder.close();
  });

  it('T3.11g recorder im 1 s: runtime.recorder_unavailable, về teleop, teleop không gián đoạn', async () => {
    const s = await setup();
    await openAndTeleop(s);
    await s.clock.drive(s.rt.startRecord({ task: 'a' }));
    await s.clock.runFor(500);
    s.recorder.silent = true;
    const t0 = s.clock.now();
    const before = s.follower.sent.length;
    await s.clock.runFor(1500);
    const err = s.events['runtime.error'].find(
      (e) => e.payload.code === 'runtime.recorder_unavailable',
    );
    expect(err).toBeDefined();
    expect(err!.t - t0).toBeGreaterThanOrEqual(1000);
    expect(err!.t - t0).toBeLessThanOrEqual(1300);
    expect(await s.rt.getState()).toBe('teleop');
    expect(stateSeq(s).slice(-2)).toEqual(['record', 'teleop']);
    expect((await s.rt.getRecord()).phase).toBe('closed');
    // vòng teleop chạy đủ nhịp suốt lúc đó (1,5 s ≈ 45 tick)
    expect(s.follower.sent.length - before).toBeGreaterThanOrEqual(44);
    await s.clock.drive(s.rt.stop());
  });

  it('recorder tự bỏ episode (abort): về teleop kèm lỗi của recorder', async () => {
    const s = await setup();
    await openAndTeleop(s);
    await s.clock.drive(s.rt.startRecord({ task: 'a' }));
    await s.clock.runFor(300);
    s.recorder.abort({
      code: 'dataset.realtime',
      message: 'camera trễ',
      detail: { kind: 'camera_stale' },
    });
    await s.clock.runFor(50);
    expect(await s.rt.getState()).toBe('teleop');
    expect((await s.rt.getRecord()).error?.detail?.['kind']).toBe('camera_stale');
    await s.clock.drive(s.rt.stop());
    s.recorder.close();
  });

  it('recorder từ chối episode.begin (camera.disconnected): startRecord ném mã đó, vẫn teleop', async () => {
    const s = await setup();
    await openAndTeleop(s);
    s.recorder.failNext = {
      type: 'episode.begin',
      error: { code: 'camera.disconnected', message: 'camera up chưa streaming' },
    };
    expect((await rejects(s, s.rt.startRecord({ task: 'a' }))).code).toBe('camera.disconnected');
    expect(await s.rt.getState()).toBe('teleop');
    await s.clock.drive(s.rt.stop());
    s.recorder.close();
  });

  it('stop() lúc record: chốt episode như stopRecord (lưu nền), phiên về idle', async () => {
    const s = await setup();
    await openAndTeleop(s);
    await s.clock.drive(s.rt.startRecord({ task: 'a' }));
    await s.clock.runFor(1000);
    await s.clock.drive(s.rt.stop());
    expect(await s.rt.getState()).toBe('idle');
    await s.clock.runFor(200);
    expect(s.recorder.episodes).toHaveLength(1);
    expect((await s.rt.getRecord()).phase).toBe('ready');
    s.recorder.close();
  });

  it('runtime.record: phát khi đổi pha và tối đa 2 Hz lúc recording', async () => {
    const s = await setup();
    await openAndTeleop(s);
    const from = s.events['runtime.record'].length;
    await s.clock.drive(s.rt.startRecord({ task: 'a' }));
    await s.clock.runFor(10_000);
    await s.clock.drive(s.rt.stopRecord());
    const ev = s.events['runtime.record'].slice(from);
    const phases = ev.map((e) => e.payload.phase);
    expect(phases[0]).toBe('recording');
    expect(phases.slice(-2)).toEqual(['saving', 'ready']);
    const rec = ev.filter((e) => e.payload.phase === 'recording');
    for (let i = 2; i < rec.length; i++)
      expect(rec[i]!.t - rec[i - 1]!.t).toBeGreaterThanOrEqual(500);
    expect(rec.length).toBeGreaterThanOrEqual(18);
    expect(rec.length).toBeLessThanOrEqual(22);
    expect(rec.at(-1)!.payload.frames).toBeGreaterThan(280);
    await s.clock.drive(s.rt.stop());
    s.recorder.close();
  });
});
