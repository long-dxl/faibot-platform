// SPDX-License-Identifier: Apache-2.0
// Ghép leader → follower theo `JointMap` (C4): `follower = leader · scale + offset`, khai tường minh. Bản gọn: dòng chọn
// leader bằng `leaderArm` (leader thứ hai, C5 `RuntimeSecondLeaderApi`), khớp follower không có leader nhận lệnh từ
// nguồn UI qua `motion` (đế, lift, jog khớp tay). Khoá luôn là khoá đầy đủ của khớp (`JointSpec.key`).
import type { ArmCapabilities, JointMap, JointSpec, LeaderArm } from '@faibotic/contracts';
import { isJointLocked, isLiftJoint, isVelocityJoint, jointKeyOf } from './device.ts';
import { failure } from './errors.ts';

/** Trường của `JointMap` và `JointMapRule` runtime biết xử lý. */
const MAP_KEYS: ReadonlySet<string> = new Set(['leaderType', 'followerType', 'rules', 'motion']);
const RULE_KEYS: ReadonlySet<string> = new Set([
  'leader',
  'follower',
  'scale',
  'offset',
  'leaderArm',
]);

/** Một dòng đã kiểm, khoá đầy đủ. */
export interface CompiledRule {
  readonly from: string;
  readonly to: string;
  readonly scale: number;
  readonly offset: number;
  /** Leader nguồn của dòng. */
  readonly arm: LeaderArm;
}

/** Bảng ghép đã kiểm với các tay đang kết nối. */
export interface CompiledJointMap {
  readonly rules: readonly CompiledRule[];
  /** Khoá follower được leader điều khiển. */
  readonly followerKeys: readonly string[];
  /** Khoá leader thứ nhất cần đọc. */
  readonly leaderKeys: readonly string[];
  /** Khoá leader thứ hai cần đọc. */
  readonly secondKeys: readonly string[];
  /** Cần leader thứ nhất (có dòng `primary`). */
  readonly needsPrimary: boolean;
  /** Cần leader thứ hai (có dòng `second`). */
  readonly needsSecond: boolean;
  /** Khoá khớp tay vị trí lái bằng jog từ nguồn UI. */
  readonly jogKeys: readonly string[];
  /** Khoá ba trục đế (`x.vel`, `y.vel`, `theta.vel` theo thứ tự plugin) khi đế có trong `motion`; không: `null`. */
  readonly baseKeys: readonly string[] | null;
  /** Khoá lift khi lift có trong `motion`; không: `null`. */
  readonly liftKey: string | null;
}

/** Tay tham gia bảng ghép. */
export interface MapArm {
  readonly type: string;
  readonly joints: readonly JointSpec[];
}

/** Follower tham gia bảng ghép (cần `capabilities` để biết đế/lift có khoá không). */
export interface MapFollower extends MapArm {
  readonly capabilities: Pick<ArmCapabilities, 'base' | 'lift'>;
}

/**
 * Kiểm bảng ghép: đúng loại tay, tên khớp có trong plugin, khớp follower không bị khoá (`locked`, đế khoá vì thiếu
 * `base`, lift khoá vì thiếu `lift`), dòng ghép chỉ trỏ vào khớp tay vị trí (trục đế và lift chỉ lái qua `motion`),
 * mỗi khớp follower chỉ có một nguồn, hệ số hữu hạn. Leader được chỉ tới chưa kết nối (`leader`/`second` là `null`)
 * thì sai. Sai thì ném `runtime.invalid_joint_map`. Bảng một phần hợp lệ: khớp follower không có trong bảng không nhận
 * lệnh nào trong phiên (giữ goal lúc vào phiên).
 */
export function compileJointMap(
  map: JointMap,
  leader: MapArm | null,
  follower: MapFollower,
  second: MapArm | null = null,
): CompiledJointMap {
  const bad = (message: string): never => {
    throw failure('runtime.invalid_joint_map', `JointMap: ${message}`);
  };
  if (typeof map !== 'object' || map === null) bad('không phải object');
  for (const k of Object.keys(map)) if (!MAP_KEYS.has(k)) bad(`trường ${k} runtime chưa hỗ trợ`);
  const rawRules: unknown = map.rules;
  if (!Array.isArray(rawRules)) bad('rules không phải mảng');
  for (const r of map.rules) {
    if (typeof r !== 'object' || r === null) bad('dòng không phải object');
    for (const k of Object.keys(r))
      if (!RULE_KEYS.has(k)) bad(`trường rules.${k} runtime chưa hỗ trợ`);
  }
  if (map.followerType !== follower.type)
    bad(`followerType ${map.followerType} ≠ ${follower.type}`);
  const motionRaw: unknown = map.motion;
  if (motionRaw !== undefined && !Array.isArray(motionRaw)) bad('motion không phải mảng');
  const motion = map.motion ?? [];
  if (map.rules.length === 0 && motion.length === 0) bad('không có dòng nào');

  const fSpec = new Map(follower.joints.map((j) => [j.name, j]));
  const fByKey = new Map(follower.joints.map((j) => [jointKeyOf(j), j]));
  /** Khớp follower theo tên trần hoặc khoá đầy đủ. */
  const fJoint = (name: string): JointSpec | undefined => fSpec.get(name) ?? fByKey.get(name);

  const seen = new Set<string>();
  const rules: CompiledRule[] = [];
  let needsPrimary = false;
  let needsSecond = false;
  for (const r of map.rules) {
    const arm: unknown = r.leaderArm ?? 'primary';
    if (arm !== 'primary' && arm !== 'second') bad(`leaderArm ${String(arm)} không hợp lệ`);
    const src = arm === 'second' ? second : leader;
    if (src === null) {
      bad(
        arm === 'second'
          ? `dòng ${r.follower} dùng leader thứ hai mà leader thứ hai chưa kết nối`
          : `dòng ${r.follower} dùng leader mà leader chưa kết nối`,
      );
    }
    if (map.leaderType !== src!.type) bad(`leaderType ${map.leaderType} ≠ ${src!.type}`);
    const lj = src!.joints.find((j) => j.name === r.leader || jointKeyOf(j) === r.leader);
    if (!lj) bad(`leader không có khớp ${r.leader}`);
    const fj = fJoint(r.follower);
    if (!fj) bad(`follower không có khớp ${r.follower}`);
    const to = jointKeyOf(fj!);
    // Khớp khoá (C4 `JointSpec.locked`, đế/lift khoá) không nhận lệnh: bảng ghép lái nó là sai, không bỏ qua im lặng.
    if (isJointLocked(follower.capabilities, fj!))
      bad(`khớp follower ${r.follower} bị khoá, không nhận lệnh`);
    // Trục đế và lift có bộ lọc riêng (trần, dốc, về gốc): chỉ lái qua `motion`, không ghép từ leader.
    if (isVelocityJoint(fj!) || isLiftJoint(fj!))
      bad(`khớp follower ${r.follower} chỉ lái được qua motion`);
    if (seen.has(to)) bad(`khớp follower ${r.follower} có hai nguồn`);
    if (!Number.isFinite(r.scale) || !Number.isFinite(r.offset)) bad(`hệ số của ${r.follower}`);
    seen.add(to);
    if (arm === 'second') needsSecond = true;
    else needsPrimary = true;
    rules.push({
      from: jointKeyOf(lj!),
      to,
      scale: r.scale,
      offset: r.offset,
      arm: arm as LeaderArm,
    });
  }

  const jogKeys: string[] = [];
  const baseKeys: string[] = [];
  let liftKey: string | null = null;
  const inMotion = new Set<string>();
  for (const name of motion) {
    if (typeof name !== 'string') bad('motion có phần tử không phải chuỗi');
    const fj = fJoint(name);
    if (!fj) bad(`motion: follower không có khớp ${name}`);
    const key = jointKeyOf(fj!);
    if (inMotion.has(key)) bad(`motion: khớp ${name} khai hai lần`);
    inMotion.add(key);
    if (seen.has(key)) bad(`khớp ${name} vừa có trong rules vừa ở motion`);
    if (isJointLocked(follower.capabilities, fj!))
      bad(`motion: khớp ${name} bị khoá (đế thiếu base, lift thiếu lift, hoặc locked)`);
    if (isVelocityJoint(fj!)) baseKeys.push(key);
    else if (isLiftJoint(fj!)) liftKey = key;
    else jogKeys.push(key);
  }
  const allBase = follower.joints.filter(isVelocityJoint).map(jointKeyOf);
  if (baseKeys.length > 0 && baseKeys.length !== allBase.length) {
    bad(`motion: đế phải có đủ ${allBase.join(', ')}`);
  }
  const ordered = allBase.filter((k) => baseKeys.includes(k));
  return {
    rules,
    followerKeys: rules.map((r) => r.to),
    leaderKeys: [...new Set(rules.filter((r) => r.arm === 'primary').map((r) => r.from))],
    secondKeys: [...new Set(rules.filter((r) => r.arm === 'second').map((r) => r.from))],
    needsPrimary,
    needsSecond,
    jogKeys,
    baseKeys: ordered.length > 0 ? ordered : null,
    liftKey,
  };
}

/**
 * Lệnh follower từ trạng thái leader; thiếu bất kỳ khớp nào của leader thứ nhất thì `null` (coi như không có lệnh mới).
 * Leader thứ hai không có số đọc (`second = null`): bỏ các dòng của nó, khớp đó giữ goal cuối. Bảng không có dòng nào
 * (chỉ `motion`): `{}`.
 */
export function applyJointMap(
  m: CompiledJointMap,
  leader: Readonly<Record<string, number>> | null,
  second: Readonly<Record<string, number>> | null = null,
): Record<string, number> | null {
  const out: Record<string, number> = {};
  for (const r of m.rules) {
    // Leader thứ hai không có số đọc (rớt giữa phiên): tay của nó giữ goal cuối, tay kia vẫn chạy.
    if (r.arm === 'second' && second === null) continue;
    const src = r.arm === 'second' ? second : leader;
    const v = src?.[r.from];
    if (v === undefined || !Number.isFinite(v)) return null;
    out[r.to] = v * r.scale + r.offset;
  }
  return out;
}
