// SPDX-License-Identifier: Apache-2.0
// TM.14 (lane m1-record, ADR ghi dataset M1 ở LOG-GD0 22/11): runtime ghi dataset với follower Faibot M1 trên đường thật
// runtime ↔ HAL `faibot_m1` ↔ StsBus ↔ VirtualM1, đồng hồ ảo, recorder giả qua cổng ghi thật (`record-link`).
// - meta = `v0_6_1.m1DatasetMeta` (15 khớp theo `M1_JOINTS` của hal, `robot_type = faibot_m1`), camera theo cấu hình;
// - `action` và `observation.state` luôn 15 chiều; khớp được lái = goal đã kẹp gửi tới servo; khớp ngoài bảng ghép =
//   goal đang giữ (vị trí đọc ngay sau `configure`, không đổi cả episode dù người đẩy tay); lift khoá = vị trí đọc ở tick;
// - rollout và policy vẫn từ chối M1 (lý do mới); lỗi đọc nhiệt lúc vào phiên mang `detail.phase = 'entry_check'`.
import type { ContractError, JointMap, RuntimeEvents } from '@faibotic/contracts';
import { M1_JOINTS, createM1Plugin, createSo101Plugin } from '@faibotic/hal';
import type { VirtualM1 } from '@faibotic/sim';
import { describe, expect, it } from 'vitest';
import { VirtualClock, toContractError } from '../src/index.ts';
import { recordAction, recordActionFill } from '../src/record/action.ts';
import { createRecordLinkPair, FakeRecorder, type FakeEpisode } from '../src/testing/index.ts';
import { BasicRig, createControlRuntime, simClockOf } from '../src/worker/index.ts';
import { lerobotDatasetMeta } from '../src/worker/meta.ts';

const SO = ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'];
const ARM = ['pan', 'shoulder', 'elbow', 'wrist_flex', 'wrist_roll', 'gripper'];
/** Khớp mỗi tay M1 v0.5 theo thứ tự SDK (có yaw cổ tay, không có trong bảng ghép SO-101). */
const M1_ARM = ['pan', 'shoulder', 'elbow', 'wrist_flex', 'wrist_yaw', 'wrist_roll', 'gripper'];
const NAMES = M1_JOINTS.map((j) => `${j}.pos`);
const col = (j: string) => NAMES.indexOf(`${j}.pos`);

const rules = (side: 'left' | 'right', mirror: boolean): JointMap['rules'] =>
  SO.map((m, i) => ({
    leader: m,
    follower: `${side}_${ARM[i]!}`,
    scale: mirror && (m === 'shoulder_pan' || m === 'wrist_roll') ? -1 : 1,
    offset: 0,
  }));
const LEFT_MAP: JointMap = {
  leaderType: 'so101_leader',
  followerType: 'faibot_m1',
  rules: rules('left', false),
};
const SYM_MAP: JointMap = {
  leaderType: 'so101_leader',
  followerType: 'faibot_m1',
  rules: [...rules('left', false), ...rules('right', true)],
};

function setup() {
  const clock = new VirtualClock();
  const sim = simClockOf(clock);
  const rig = new BasicRig({
    clock: { now: () => clock.now(), sleep: (ms) => clock.sleepUntil(clock.now() + ms) },
  });
  const link = createRecordLinkPair();
  const errors: RuntimeEvents['runtime.error'][] = [];
  const rt = createControlRuntime({
    clock,
    rig,
    recordLink: link.runtime,
    plugins: {
      so101_leader: createSo101Plugin('leader', { clock: sim }),
      faibot_m1: createM1Plugin({ clock: sim }),
    },
    emit: (e, payload) => {
      if (e === 'runtime.error') errors.push(payload as RuntimeEvents['runtime.error']);
    },
  });
  const recorder = new FakeRecorder({ clock, port: link.recorder });
  const m1: VirtualM1 = rig.m1('follower');
  return { clock, rig, rt, m1, recorder, errors };
}
type S = ReturnType<typeof setup>;
const fake = { main: { kind: 'fake' as const } };
/** Ba bus ảo của M1 v0.5 (left, right, base). */
const fakeM1 = {
  left: { kind: 'fake' as const },
  right: { kind: 'fake' as const },
  base: { kind: 'fake' as const },
};

async function err(p: Promise<unknown>, clock: VirtualClock): Promise<ContractError> {
  try {
    await clock.drive(p);
  } catch (e) {
    return toContractError(e);
  }
  throw new Error('không ném');
}

async function ready(s: S): Promise<void> {
  await s.clock.drive(s.rt.connect({ role: 'leader', type: 'so101_leader', buses: fake }));
  await s.clock.drive(s.rt.simPresetCalibration('leader'));
  await s.clock.drive(s.rt.connect({ role: 'follower', type: 'faibot_m1', buses: fakeM1 }));
  await s.clock.drive(s.rt.simPresetCalibration('follower'));
}

/** Ghi một episode `ms` mili giây với bảng `map`; `during` chạy ở giữa episode (người đẩy tay, nâng lift). */
async function recordOne(
  s: S,
  map: JointMap,
  ms: number,
  during?: () => void,
): Promise<FakeEpisode> {
  await s.clock.drive(s.rt.startTeleop({ map, fps: 30 }));
  await s.clock.runFor(300);
  await s.clock.drive(s.rt.startRecord({ task: 'gắp khối' }));
  await s.clock.runFor(ms / 2);
  during?.();
  await s.clock.runFor(ms / 2);
  await s.clock.drive(s.rt.stopRecord());
  await s.clock.drive(s.rt.stop());
  return s.recorder.episodes.at(-1)!;
}

const column = (ep: FakeEpisode, key: 'action' | 'state', j: string) =>
  ep.samples.map((x) => x[key][col(j)]!);

describe('TM.14 meta dataset M1', () => {
  const cameras = [
    { name: 'up', width: 64, height: 48, fps: 30 },
    { name: 'wrist', width: 48, height: 32, fps: 30 },
  ];

  it('TM.14.meta: lerobotDatasetMeta(faibot_m1) = meta dataset M1 viết tay (v0_6_1.m1DatasetMeta), names theo M1_JOINTS của hal', () => {
    const meta = lerobotDatasetMeta({
      repoId: 'lab/m1',
      fps: 30,
      follower: createM1Plugin(),
      cameras,
    });
    // Trọng tài viết tay theo quy ước `lerobot-record` 0.6.1 (runtime không được nhập lerobot-compat ngoài worker/).
    const vec = { dtype: 'float32', shape: [15], names: NAMES };
    const video = (h: number, w: number) => ({
      dtype: 'video',
      shape: [h, w, 3],
      names: ['height', 'width', 'channels'],
    });
    expect(meta).toStrictEqual({
      repoId: 'lab/m1',
      robotType: 'faibot_m1',
      fps: 30,
      features: {
        action: vec,
        'observation.state': vec,
        'observation.images.up': video(48, 64),
        'observation.images.wrist': video(32, 48),
      },
    });
    expect(M1_JOINTS).toEqual([
      ...M1_ARM.map((j) => `left_${j}`),
      ...M1_ARM.map((j) => `right_${j}`),
      'lift',
    ]);
    expect(Object.keys(meta.features)).toEqual([
      'action',
      'observation.state',
      'observation.images.up',
      'observation.images.wrist',
    ]);
  });

  it('TM.14.meta_order: plugin faibot_m1 khai khớp lệch thứ tự spec.all_joint_names() → ném, không dựng meta sai tên', () => {
    const p = createM1Plugin();
    const swapped = { ...p, joints: [p.joints[6]!, ...p.joints.slice(0, 6), ...p.joints.slice(7)] };
    expect(() =>
      lerobotDatasetMeta({ repoId: 'lab/m1', fps: 30, follower: swapped, cameras: [] }),
    ).toThrow(/lệch thứ tự dataset M1/);
    const short = { ...p, joints: p.joints.slice(0, 12) };
    expect(() =>
      lerobotDatasetMeta({ repoId: 'lab/m1', fps: 30, follower: short, cameras: [] }),
    ).toThrow(/lệch thứ tự dataset M1/);
  });

  it('TM.14.meta_so101: SO-101 không đổi (so_follower, 6 khớp)', () => {
    const meta = lerobotDatasetMeta({
      repoId: 'lab/so',
      fps: 30,
      follower: createSo101Plugin('follower'),
      cameras: [],
    });
    expect(meta.robotType).toBe('so_follower');
    expect(meta.features['action']?.names).toEqual(SO.map((m) => `${m}.pos`));
  });
});

describe('TM.14 action đủ chiều (record/action.ts)', () => {
  const joints = [{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'lift', locked: true }];
  const anchor = { 'a.pos': 1, 'b.pos': 2, 'c.pos': 3, 'lift.pos': 4 };

  it('TM.14.fill: khớp được lái không có giá trị giữ; khớp ngoài bảng và khớp bị chặn giữ anchor; khớp khoá đọc ở tick', () => {
    const f = recordActionFill(joints, ['a.pos', 'b.pos'], ['b.pos'], anchor);
    expect(f.hold).toStrictEqual({ 'b.pos': 2, 'c.pos': 3 });
    expect(f.read).toStrictEqual(['lift.pos']);
    expect(recordAction(f, { 'a.pos': 10 }, { 'a.pos': 9, 'c.pos': 30, 'lift.pos': 40 })).toEqual({
      'a.pos': 10,
      'b.pos': 2,
      'c.pos': 3,
      'lift.pos': 40,
    });
  });

  it('TM.14.fill_lost: mất số đọc → khớp khoá vắng (bên ghi dùng action trước, held); anchor thiếu/NaN → không bịa số', () => {
    const f = recordActionFill(joints, ['a.pos'], [], { 'a.pos': 1, 'b.pos': Number.NaN });
    expect(f.hold).toStrictEqual({});
    const a = recordAction(f, { 'a.pos': 10 }, null);
    expect(a).toStrictEqual({ 'a.pos': 10 });
    expect(recordAction(f, { 'a.pos': 10 }, { 'lift.pos': Number.NaN })).toStrictEqual({
      'a.pos': 10,
    });
  });

  it('TM.14.fill_full_map: bảng ghép đủ khớp, không khớp khoá → action là đúng goal (cùng đối tượng)', () => {
    const j = joints.slice(0, 3);
    const f = recordActionFill(j, ['a.pos', 'b.pos', 'c.pos'], [], anchor);
    const goal = { 'a.pos': 1, 'b.pos': 2, 'c.pos': 3 };
    expect(recordAction(f, goal, null)).toBe(goal);
  });

  it('TM.14.fill_goal_wins: goal có khoá trùng thì goal thắng giá trị giữ và vị trí đọc', () => {
    const f = { hold: { 'a.pos': 1 }, read: ['lift.pos'] };
    expect(recordAction(f, { 'a.pos': 5, 'lift.pos': 6 }, { 'lift.pos': 7 })).toEqual({
      'a.pos': 5,
      'lift.pos': 6,
    });
  });
});

describe('TM.14 ghi M1 trên VirtualM1', () => {
  it('TM.14.record.mirror: hai tay đối xứng, lift nâng giữa episode → 15 chiều, không held, lift action = vị trí đọc từng khung', async () => {
    const s = setup();
    await ready(s);
    const st = await s.clock.drive(s.rt.openDataset({ repoId: 'lab/m1', fps: 30, cameras: [] }));
    expect(st.phase).toBe('ready');
    const lift0 = s.m1.joints()['lift']!;
    const ep = await recordOne(s, SYM_MAP, 3000, () => s.m1.setPose({ lift: lift0 + 0.1 }));
    expect(s.recorder.discarded).toEqual([]);
    expect(s.errors).toEqual([]);
    expect(ep.samples.length).toBeGreaterThanOrEqual(88);
    for (const x of ep.samples) {
      expect(x.action).toHaveLength(15);
      expect(x.state).toHaveLength(15);
      expect(x.held).toBe(0);
      expect([...x.action, ...x.state].every(Number.isFinite)).toBe(true);
    }
    const la = column(ep, 'action', 'lift');
    const ls = column(ep, 'state', 'lift');
    expect(la).toEqual(ls);
    // lift đã nâng: action theo vị trí đọc, không đứng ở giá trị lúc vào phiên
    expect(Math.max(...la) - Math.min(...la)).toBeGreaterThan(10);
    // 12 khớp được lái: action là lệnh (đổi theo leader), cả hai tay
    for (const side of ['left', 'right']) {
      const a = column(ep, 'action', `${side}_pan`);
      expect(Math.max(...a) - Math.min(...a)).toBeGreaterThan(0.5);
    }
  }, 60_000);

  it('TM.14.record.left: chỉ lái tay trái, người đẩy tay phải giữa episode → action tay phải = goal giữ (không đổi), state đổi', async () => {
    const s = setup();
    await ready(s);
    await s.clock.drive(s.rt.openDataset({ repoId: 'lab/m1', fps: 30, cameras: [] }));
    const q = s.m1.joints();
    const ep = await recordOne(s, LEFT_MAP, 3000, () =>
      s.m1.setPose({ right_pan: q['right_pan']! + 0.3, right_elbow: q['right_elbow']! + 0.2 }),
    );
    expect(s.recorder.discarded).toEqual([]);
    expect(ep.samples.every((x) => x.held === 0)).toBe(true);
    const first = ep.samples[0]!;
    for (const j of ARM.map((a) => `right_${a}`)) {
      const a = column(ep, 'action', j);
      // goal giữ: một giá trị cho cả episode, bằng vị trí đọc lúc chưa ai đẩy
      expect(new Set(a).size, j).toBe(1);
      expect(a[0], j).toBe(first.state[col(j)]);
    }
    for (const j of ['right_pan', 'right_elbow']) {
      const st = column(ep, 'state', j);
      expect(Math.max(...st.map((v) => Math.abs(v - st[0]!))), j).toBeGreaterThan(1);
    }
    // lift khoá đứng yên: action = state
    expect(column(ep, 'action', 'lift')).toEqual(column(ep, 'state', 'lift'));
    // tay trái được lái
    const lp = column(ep, 'action', 'left_pan');
    expect(Math.max(...lp) - Math.min(...lp)).toBeGreaterThan(0.5);
  }, 60_000);

  it('TM.14.sim_push: lỗi giả right_arm_pushed rồi lift_raised giữa episode tay trái (đường Studio dùng) → action tay phải giữ, lift theo vị trí đọc', async () => {
    const s = setup();
    await ready(s);
    await s.clock.drive(s.rt.openDataset({ repoId: 'lab/m1', fps: 30, cameras: [] }));
    await s.clock.drive(s.rt.startTeleop({ map: LEFT_MAP, fps: 30 }));
    await s.clock.runFor(300);
    await s.clock.drive(s.rt.startRecord({ task: 'gắp' }));
    await s.clock.runFor(1000);
    await s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'right_arm_pushed' }));
    await s.clock.runFor(500);
    await s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'lift_raised' }));
    await s.clock.runFor(1000);
    await s.clock.drive(s.rt.stopRecord());
    await s.clock.drive(s.rt.stop());
    expect(s.recorder.discarded).toEqual([]);
    const ep = s.recorder.episodes.at(-1)!;
    for (const j of ['right_pan', 'right_elbow']) {
      expect(new Set(column(ep, 'action', j)).size, j).toBe(1);
      const st = column(ep, 'state', j);
      expect(Math.max(...st) - Math.min(...st), j).toBeGreaterThan(1);
    }
    const la = column(ep, 'action', 'lift');
    expect(la).toEqual(column(ep, 'state', 'lift'));
    expect(Math.max(...la) - Math.min(...la)).toBeGreaterThan(10);
  }, 60_000);

  it('TM.14.record.reentry: hai episode khác bảng ghép trong cùng dataset → goal giữ lấy lại ở mỗi lần vào phiên', async () => {
    const s = setup();
    await ready(s);
    await s.clock.drive(s.rt.openDataset({ repoId: 'lab/m1', fps: 30, cameras: [] }));
    const e1 = await recordOne(s, SYM_MAP, 1500);
    const rp = column(e1, 'state', 'right_pan').at(-1)!;
    const e2 = await recordOne(s, LEFT_MAP, 1500);
    expect(s.recorder.episodes).toHaveLength(2);
    const a = column(e2, 'action', 'right_pan');
    expect(new Set(a).size).toBe(1);
    expect(Math.abs(a[0]! - rp)).toBeLessThan(1);
    expect(a[0]).toBe(e2.samples[0]!.state[col('right_pan')]);
  }, 60_000);

  it('TM.14.lock.rollout: rollout và policy vẫn từ chối M1 (field followerType, lý do chưa có model), startRecord được', async () => {
    const s = setup();
    await ready(s);
    const e1 = await err(s.rt.startRollout({}), s.clock);
    expect(e1).toMatchObject({
      code: 'runtime.invalid_argument',
      detail: { field: 'followerType', followerType: 'faibot_m1' },
    });
    expect(e1.message).toMatch(/chưa chạy policy được với follower faibot_m1/);
    expect(e1.message).not.toMatch(/ghi/);
    let loaded = false;
    const policy = {
      load: () => {
        loaded = true;
        return Promise.reject(new Error('không được gọi'));
      },
    };
    const rt = s.rt as unknown as {
      startPolicyRollout(r: { policy: typeof policy }): Promise<unknown>;
    };
    const e2 = await err(rt.startPolicyRollout({ policy }), s.clock);
    expect(e2.detail?.['field']).toBe('followerType');
    expect(loaded).toBe(false);
  });
});

describe('TM.14 lỗi đọc nhiệt lúc vào phiên (trước configure)', () => {
  it('TM.14.entry_check: M1 thiếu servo → readTemperatures lỗi, detail.phase = entry_check, không gói bật torque nào', async () => {
    const s = setup();
    await ready(s);
    await s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'motor_missing' }));
    const t = s.clock.now();
    const e = await err(s.rt.startTeleop({ map: SYM_MAP, fps: 30 }), s.clock);
    expect(e.detail?.['phase']).toBe('entry_check');
    for (const n of M1_JOINTS) {
      expect(s.m1.writesTo(n).filter((w) => w.atMs >= t && w.address === 40)).toHaveLength(0);
    }
    expect(await s.rt.getState()).toBe('idle');
  });

  it('TM.14.entry_check_overheat: quá nhiệt lúc vào phiên giữ dạng cũ (temperatureC, không gắn phase)', async () => {
    const s = setup();
    await ready(s);
    await s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'overheat' }));
    const e = await err(s.rt.startTeleop({ map: SYM_MAP, fps: 30 }), s.clock);
    expect(e.code).toBe('bus.overheat');
    expect(e.detail?.['temperatureC']).toBeTypeOf('number');
    expect(e.detail?.['phase']).toBeUndefined();
  });
});
