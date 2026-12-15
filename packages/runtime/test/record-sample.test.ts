// SPDX-License-Identifier: Apache-2.0
// C5 record-link: mẫu gửi recorder không bao giờ có giá trị không hữu hạn (writer từ chối khung đó bằng
// `dataset.frame_invalid`). State chỉ lấy từ số đọc follower, action chỉ từ lệnh (`record-link`); phần tử nào
// không lấy từ nguồn chính của tick thì đặt bit `held` và tính vào `MAX_HELD_RUN`.
import { createSo101Plugin } from '@faibotic/hal';
import { describe, expect, it } from 'vitest';
import { RecordController } from '../src/record/controller.ts';
import { MAX_HELD_RUN, VirtualClock } from '../src/index.ts';
import { RECORD_HELD } from '@faibotic/contracts';
import { createRecordLinkPair, FakeRecorder } from '../src/testing/index.ts';
import { lerobotDatasetMeta } from '../src/worker/meta.ts';

const MOTORS = [
  'shoulder_pan',
  'shoulder_lift',
  'elbow_flex',
  'wrist_flex',
  'wrist_roll',
  'gripper',
];
const pos = (v: number, skip: readonly string[] = []) =>
  Object.fromEntries(MOTORS.filter((m) => !skip.includes(m)).map((m) => [`${m}.pos`, v]));

async function recording() {
  const clock = new VirtualClock();
  const link = createRecordLinkPair();
  const recorder = new FakeRecorder({ clock, port: link.recorder });
  const rc = new RecordController({
    clock,
    port: link.runtime,
    emit: () => undefined,
    openTimeoutMs: 5000,
    silenceMs: 1000,
    onLost: () => undefined,
  });
  const meta = lerobotDatasetMeta({
    repoId: 'lab/x',
    fps: 30,
    follower: createSo101Plugin('follower'),
    cameras: [],
  });
  await clock.drive(rc.open({ repoId: 'lab/x', fps: 30, meta, cameras: [] }));
  rc.markRecording(await clock.drive(rc.begin('gắp')));
  return { clock, rc, recorder };
}

const finite = (a: Float32Array) => Array.from(a).every(Number.isFinite);
const BOTH = RECORD_HELD.STATE | RECORD_HELD.ACTION;

describe('C5 record: mẫu không có NaN, held đúng nghĩa', () => {
  it('record.first_tick_lost: tick đầu mất gói đọc, không lệnh mới → state = lastPresent, action = goal cuối, held STATE|ACTION', async () => {
    const { clock, rc, recorder } = await recording();
    rc.tick(0, 1000);
    const err = rc.sample({
      tick: 0,
      t: 1000,
      present: null,
      lastPresent: pos(1),
      sent: false,
      goal: pos(2),
    });
    await clock.runFor(5);
    expect(err).toBeNull();
    const smp = recorder.current!.samples;
    expect(smp).toHaveLength(1);
    expect(Array.from(smp[0]!.state)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(Array.from(smp[0]!.action)).toEqual([2, 2, 2, 2, 2, 2]);
    expect(smp[0]!.held).toBe(BOTH);
  });

  it('record.present_partial: present thiếu một khớp, một khớp NaN; goal thiếu một khớp → lấy state/action trước, held STATE|ACTION', async () => {
    const { clock, rc, recorder } = await recording();
    rc.tick(0, 1000);
    expect(
      rc.sample({
        tick: 0,
        t: 1000,
        present: pos(1),
        lastPresent: pos(9),
        sent: true,
        goal: pos(2),
      }),
    ).toBeNull();
    rc.tick(1, 1033);
    const err = rc.sample({
      tick: 1,
      t: 1033,
      present: { ...pos(5, ['gripper']), 'wrist_roll.pos': Number.NaN },
      lastPresent: pos(9),
      sent: true,
      goal: pos(3, ['shoulder_pan']),
    });
    await clock.runFor(5);
    expect(err).toBeNull();
    const smp = recorder.current!.samples;
    expect(smp.map((x) => x.held)).toEqual([0, BOTH]);
    expect(Array.from(smp[1]!.state)).toEqual([5, 5, 5, 5, 1, 1]);
    expect(Array.from(smp[1]!.action)).toEqual([2, 3, 3, 3, 3, 3]);
    expect(smp.every((x) => finite(x.state) && finite(x.action))).toBe(true);
  });

  it('record.present_partial_gap: present thiếu một khớp liên tục → tính vào MAX_HELD_RUN, bỏ bằng gap', async () => {
    const { rc } = await recording();
    let err = null;
    let k = 0;
    for (; k < 10 && !err; k++) {
      rc.tick(k, 1000 + k * 33);
      err = rc.sample({
        tick: k,
        t: 1000 + k * 33,
        present: pos(1, ['gripper']),
        lastPresent: pos(1),
        sent: true,
        goal: pos(2),
      });
    }
    expect(err).toMatchObject({ code: 'dataset.realtime', detail: { kind: 'gap' } });
    expect(k).toBe(MAX_HELD_RUN + 1);
  });

  it('record.no_reading_state: tick đầu mất gói, lastPresent thiếu khớp → no_reading (state), không dùng goal làm state', async () => {
    const { clock, rc, recorder } = await recording();
    rc.tick(0, 1000);
    const err = rc.sample({
      tick: 0,
      t: 1000,
      present: null,
      lastPresent: pos(1, ['gripper']),
      sent: true,
      goal: pos(2),
    });
    await clock.runFor(5);
    expect(err).toMatchObject({
      code: 'dataset.realtime',
      detail: { kind: 'no_reading', missing: 'state' },
    });
    expect(recorder.current!.samples).toEqual([]);
  });

  it('record.no_reading_action: tick đầu goal thiếu khớp → no_reading (action), không dùng vị trí servo làm action', async () => {
    const { clock, rc, recorder } = await recording();
    rc.tick(0, 1000);
    const err = rc.sample({
      tick: 0,
      t: 1000,
      present: pos(1),
      lastPresent: pos(1),
      sent: true,
      goal: pos(2, ['shoulder_pan']),
    });
    await clock.runFor(5);
    expect(err).toMatchObject({
      code: 'dataset.realtime',
      detail: { kind: 'no_reading', missing: 'action' },
    });
    expect(recorder.current!.samples).toEqual([]);
  });
});
