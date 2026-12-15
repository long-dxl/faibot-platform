// SPDX-License-Identifier: Apache-2.0
// C5 record + C9 v0.2: `openDataset` với `resume` chuyển cờ xuống cổng ghi, ghi tiếp sau các episode đã chốt,
// `RecordStatus.recovery` chuyển tiếp từ recorder. Lỗi kho của recorder (`exists`, `locked`, `resume_mismatch`)
// đi lên nguyên mã, không chạm thiết bị, không đổi phiên. Không `resume` giữ hành vi bản D1 (kho trống).
import type { ContractError, DatasetRecovery } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import { Runtime, VirtualClock, toContractError } from '../src/index.ts';
import {
  createRecordLinkPair,
  FakeRecorder,
  type FakeRecorderOptions,
} from '../src/testing/index.ts';
import { connectArm, harness, MAP, type FakeArm } from './fakes.ts';

const RECOVERED: DatasetRecovery = {
  state: 'recovered',
  episodes: 2,
  frames: 600,
  lostEpisode: 2,
  removed: ['data/chunk-000/file-002.parquet.tmp'],
};

async function setup(existing?: FakeRecorderOptions['existing']) {
  const clock = new VirtualClock();
  const link = createRecordLinkPair();
  const h = harness(clock, { recordLink: link.runtime });
  const rt = new Runtime(h.deps);
  const recorder = new FakeRecorder({
    clock,
    port: link.recorder,
    ...(existing ? { existing } : {}),
  });
  await connectArm(clock, rt, h, 'leader');
  await connectArm(clock, rt, h, 'follower');
  return { clock, rt, recorder, ...h };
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

/** Dấu vết thiết bị của một tay: lệnh ghi, torque, calibration, configure, đường khẩn, resume bus. */
const trace = (a: FakeArm) => ({
  sent: a.sent.length,
  torque: a.torqueLog.length,
  apply: a.applyLog.length,
  configures: a.configures,
  forcedOff: a.forcedOff,
  resumes: a.resumes,
});

describe('C5 record: openDataset resume (C9 v0.2)', () => {
  it('resume: ghi tiếp sau 2 episode đã chốt; chỉ số episode nối tiếp; recovery chuyển tiếp tới RecordStatus và runtime.record', async () => {
    const s = await setup({ episodes: 2, frames: 600, recovery: RECOVERED });
    await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    const st = await s.clock.drive(
      s.rt.openDataset({ repoId: 'lab/demo', fps: 30, cameras: [], resume: true }),
    );
    expect(s.recorder.opens).toEqual([{ resume: true }]);
    expect(st).toMatchObject({
      phase: 'ready',
      episodes: 2,
      totalFrames: 600,
      recovery: RECOVERED,
    });
    const ev = s.events['runtime.record'].at(-1)!.payload;
    expect(ev.recovery).toEqual(RECOVERED);

    const { episodeIndex } = await s.clock.drive(s.rt.startRecord({ task: 'gắp' }));
    expect(episodeIndex).toBe(2);
    await s.clock.runFor(1000);
    const ep = await s.clock.drive(s.rt.stopRecord());
    expect(ep.index).toBe(2);
    expect(ep.frames).toBeGreaterThan(25);
    const after = await s.rt.getRecord();
    expect(after).toMatchObject({ episodes: 3, totalFrames: 600 + ep.frames, recovery: RECOVERED });

    const handle = await s.clock.drive(s.rt.finalizeDataset());
    expect(handle).toMatchObject({ totalEpisodes: 3, totalFrames: 600 + ep.frames });
    // Dataset đóng: recovery của lần mở đó không còn.
    expect((await s.rt.getRecord()).recovery).toBeUndefined();
    await s.clock.drive(s.rt.stop());
  });

  it('resume vào kho trống: như ghi mới, episode 0, không có recovery', async () => {
    const s = await setup();
    const st = await s.clock.drive(
      s.rt.openDataset({ repoId: 'lab/new', fps: 30, cameras: [], resume: true }),
    );
    expect(s.recorder.opens).toEqual([{ resume: true }]);
    expect(st).toMatchObject({ phase: 'ready', episodes: 0, totalFrames: 0 });
    expect(st.recovery).toBeUndefined();
    await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    expect((await s.clock.drive(s.rt.startRecord({ task: 'x' }))).episodeIndex).toBe(0);
    await s.clock.runFor(200);
    await s.clock.drive(s.rt.stopRecord());
    await s.clock.drive(s.rt.finalizeDataset());
    await s.clock.drive(s.rt.stop());
  });

  it('không resume (như D1): kho trống ghi bình thường, gửi resume = false', async () => {
    const s = await setup();
    await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    const st = await s.clock.drive(s.rt.openDataset({ repoId: 'lab/demo', fps: 30, cameras: [] }));
    expect(s.recorder.opens).toEqual([{ resume: false }]);
    expect(st).toMatchObject({ phase: 'ready', episodes: 0 });
    expect(st.recovery).toBeUndefined();
    expect((await s.clock.drive(s.rt.startRecord({ task: 'x' }))).episodeIndex).toBe(0);
    await s.clock.runFor(200);
    expect((await s.clock.drive(s.rt.stopRecord())).index).toBe(0);
    await s.clock.drive(s.rt.stop());
  });

  const storeErrors: [string, (s: S) => void, ContractError['code'], string][] = [
    ['exists (không resume vào kho có dataset)', () => undefined, 'dataset.state', 'exists'],
    [
      'locked (kho đang bị writer khác giữ)',
      (s) => {
        s.recorder.failNext = {
          type: 'open',
          error: {
            code: 'dataset.state',
            message: 'dataset đang mở ở tab khác',
            detail: { reason: 'locked' },
          },
        };
      },
      'dataset.state',
      'locked',
    ],
    [
      'resume_mismatch (fps lệch info.json)',
      (s) => {
        s.recorder.failNext = {
          type: 'open',
          error: {
            code: 'dataset.meta_invalid',
            message: 'fps lệch info.json',
            detail: { reason: 'resume_mismatch', field: 'fps' },
          },
        };
      },
      'dataset.meta_invalid',
      'resume_mismatch',
    ],
  ];

  for (const [name, arrange, code, reason] of storeErrors) {
    for (const session of ['idle', 'teleop'] as const) {
      it(`lỗi kho ${name} lúc ${session}: đi lên nguyên mã, pha closed, không chạm thiết bị, phiên giữ nguyên`, async () => {
        const s = await setup({ episodes: 2, frames: 600 });
        if (session === 'teleop') await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
        arrange(s);
        const resume = reason !== 'exists';
        const before = { leader: trace(s.leader), follower: trace(s.follower) };
        const torque = { leader: s.leader.torque, follower: s.follower.torque };
        const errorsBefore = s.events['runtime.error'].length;
        const err = await rejects(
          s,
          s.rt.openDataset({ repoId: 'lab/demo', fps: 30, cameras: [], resume }),
        );
        expect(err.code).toBe(code);
        expect(err.detail).toMatchObject({ reason });
        expect(s.recorder.opens).toEqual([{ resume }]);
        expect(await s.rt.getState()).toBe(session);
        expect(await s.rt.getRecord()).toMatchObject({ phase: 'closed', repoId: null });
        expect({ leader: s.leader.torque, follower: s.follower.torque }).toEqual(torque);
        expect(s.events['runtime.error'].length).toBe(errorsBefore);
        if (session === 'idle') {
          // Không có vòng lặp chạy: mọi dấu vết thiết bị phải đứng yên.
          expect({ leader: trace(s.leader), follower: trace(s.follower) }).toEqual(before);
        } else {
          // Vòng teleop vẫn chạy bình thường; không đụng torque, calibration, đường khẩn.
          await s.clock.runFor(200);
          expect(await s.rt.getState()).toBe('teleop');
          for (const r of ['leader', 'follower'] as const) {
            const t = trace(s[r]);
            expect({ ...t, sent: 0 }).toEqual({ ...before[r], sent: 0 });
          }
          expect(s.follower.sent.length).toBeGreaterThan(before.follower.sent);
        }
        // Mở lại đúng cách vẫn được (lỗi không để runtime kẹt).
        if (reason !== 'resume_mismatch') {
          const st = await s.clock.drive(
            s.rt.openDataset({ repoId: 'lab/demo', fps: 30, cameras: [], resume: true }),
          );
          expect(st).toMatchObject({ phase: 'ready', episodes: 2 });
          await s.clock.drive(s.rt.finalizeDataset());
        }
        if (session === 'teleop') await s.clock.drive(s.rt.stop());
        s.recorder.close();
      });
    }
  }
});
