// SPDX-License-Identifier: Apache-2.0
// VirtualFake7 (WP-106): hai bus ảo riêng, ID trùng giữa hai bus, chung đồng hồ; calibration "đúng" khớp
// với biên cơ khí; hành vi bus SO-101 mặc định không đổi.
import { describe, expect, it } from 'vitest';
import { FAKE7_LAYOUT, ManualClock, VirtualFake7, VirtualStsBus } from '../../src/index.ts';

describe('VirtualFake7', () => {
  it('fake7.buses: 4 servo trên base, 3 trên wrist, ID trùng nhưng là servo khác nhau, chung đồng hồ', () => {
    const clock = new ManualClock();
    const vf = new VirtualFake7({ clock, seed: 2 });
    expect(vf.buses.base.servos.map((s) => s.id)).toEqual([1, 2, 3, 4]);
    expect(vf.buses.wrist.servos.map((s) => s.id)).toEqual([1, 2, 3]);
    expect(vf.servo('joint_1')).not.toBe(vf.servo('joint_5'));
    expect(vf.buses.base.clock).toBe(clock);
    expect(vf.buses.wrist.clock).toBe(clock);
    expect(FAKE7_LAYOUT).toHaveLength(7);
    expect(() => vf.servo('khong_co')).toThrow(RangeError);
  });

  it('fake7.calibration: sau writeCalibration, giữa biên đọc 2047, biên cơ khí trùng [range_min, range_max]', () => {
    const vf = new VirtualFake7({ seed: 4 });
    const c = vf.calibration();
    vf.writeCalibration(c);
    for (const j of FAKE7_LAYOUT) {
      const s = vf.servo(j.name);
      expect(s.getRaw('Present_Position'), j.name).toBe(2047);
      expect(c[j.name]!.id).toBe(j.id);
      vf.setActual(j.name, -1e6);
      expect(s.getRaw('Present_Position')).toBe(c[j.name]!.range_min);
      vf.setActual(j.name, 1e6);
      expect(s.getRaw('Present_Position')).toBe(c[j.name]!.range_max);
      // bản lưu EEPROM có calibration (qua tắt nguồn)
      s.powerCycle();
      expect(s.getRaw('Min_Position_Limit')).toBe(c[j.name]!.range_min);
    }
  });

  it('fake7.seed: cùng seed cùng vị trí giữa, khác seed khác; bus SO-101 mặc định vẫn ID 1–6', () => {
    expect(new VirtualFake7({ seed: 1 }).center).toEqual(new VirtualFake7({ seed: 1 }).center);
    expect(new VirtualFake7({ seed: 1 }).center).not.toEqual(new VirtualFake7({ seed: 2 }).center);
    expect(new VirtualStsBus().servos.map((s) => s.id)).toEqual([1, 2, 3, 4, 5, 6]);
  });
});
