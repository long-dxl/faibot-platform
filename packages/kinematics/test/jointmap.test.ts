// SPDX-License-Identifier: Apache-2.0
// T0.8: ánh xạ khớp radian ↔ đơn vị LeRobot đi-về lệch < 1e-9.
import so101Xml from '../model-src/so101.xml?raw';
import src_index from '../src/index.ts?raw';
import src_math from '../src/math.ts?raw';
import src_fk from '../src/fk.ts?raw';
import src_tcp from '../src/tcp.ts?raw';
import src_collide from '../src/collide.ts?raw';
import src_ik from '../src/ik.ts?raw';
import src_jointmap from '../src/jointmap.ts?raw';
import src_model_gen from '../src/model.gen.ts?raw';
import { describe, expect, it } from 'vitest';
import {
  fromLeRobot,
  fromLeRobotFeatures,
  GRIPPER_CTRL_RANGE,
  JOINTS,
  jointToLeRobot,
  SO101_MOTORS,
  so101JointMap,
  toLeRobot,
  toLeRobotFeatures,
} from '../src/index.ts';
import { mulberry32 } from './helpers.ts';

describe('T0.8 jointmap', () => {
  it('jointmap.roundtrip: radian → LeRobot → radian lệch < 1e-9', () => {
    const rnd = mulberry32(123);
    let worst = 0;
    for (let n = 0; n < 10000; n++) {
      // trong và ngoài giới hạn khớp 20%, vì hàm đổi không kẹp biên
      const q = JOINTS.map((j) => {
        const span = j.hi! - j.lo!;
        return j.lo! - 0.2 * span + rnd() * 1.4 * span;
      });
      const back = fromLeRobot(toLeRobot(q));
      const viaFeatures = fromLeRobotFeatures(toLeRobotFeatures(q));
      q.forEach((v, i) => {
        worst = Math.max(worst, Math.abs(back[i]! - v), Math.abs(viaFeatures[i]! - v));
      });
    }
    expect(worst).toBeLessThan(1e-9);
  });

  it('jointmap.names: tên khớp của mô hình trùng tên motor LeRobot, ID 1–6', () => {
    expect(JOINTS.map((j) => j.name)).toEqual([...SO101_MOTORS]);
    expect(SO101_MOTORS.map((m) => so101JointMap[m].motorId)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(Object.keys(toLeRobotFeatures([0, 0, 0, 0, 0, 0]))).toEqual([
      'shoulder_pan.pos',
      'shoulder_lift.pos',
      'elbow_flex.pos',
      'wrist_flex.pos',
      'wrist_roll.pos',
      'gripper.pos',
    ]);
  });

  it('jointmap.units: độ = rad2deg; gripper 0–100 trên ctrlrange của so101.xml', () => {
    expect(jointToLeRobot(0, Math.PI / 2)).toBeCloseTo(90, 12);
    expect(jointToLeRobot(3, -Math.PI / 4)).toBeCloseTo(-45, 12);
    expect(jointToLeRobot(5, GRIPPER_CTRL_RANGE.lo)).toBe(0);
    expect(jointToLeRobot(5, GRIPPER_CTRL_RANGE.hi)).toBe(100);
    const xml = so101Xml;
    const m = /<position[^>]*name="gripper"[^>]*ctrlrange="([^"]+)"/.exec(xml);
    expect(m?.[1]?.trim().split(/\s+/).map(Number)).toEqual([
      GRIPPER_CTRL_RANGE.lo,
      GRIPPER_CTRL_RANGE.hi,
    ]);
  });

  it('kinematics.deps: mã nguồn chỉ import tương đối hoặc @faibotic/contracts, không three/DOM', () => {
    const sources: Record<string, string> = {
      'index.ts': src_index,
      'math.ts': src_math,
      'fk.ts': src_fk,
      'tcp.ts': src_tcp,
      'collide.ts': src_collide,
      'ik.ts': src_ik,
      'jointmap.ts': src_jointmap,
      'model.gen.ts': src_model_gen,
    };
    for (const [f, src] of Object.entries(sources)) {
      for (const m of src.matchAll(/^\s*(?:import|export)[^'"]*from\s+'([^']+)'/gm)) {
        expect(m[1]!.startsWith('./') || m[1] === '@faibotic/contracts', `${f}: ${m[1]}`).toBe(
          true,
        );
      }
      expect(/\b(window|document|navigator)\b/.test(src), f).toBe(false);
    }
  });
});
