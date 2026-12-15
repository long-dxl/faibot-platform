// SPDX-License-Identifier: Apache-2.0
// Kho calibration định dạng riêng (faibot-m1-calibration/1): tách khỏi file LeRobot, đọc lại đúng, từ chối file sai.
import { describe, expect, it } from 'vitest';
import { buildM1Doc, M1_DOC_SERVOS, M1_GRIPPERS, M1_ZERO_SERVOS } from '../runtime/fake-m1.ts';
import {
  DeviceCalibrationFileError,
  DeviceCalibrationStore,
  deviceCalibrationFileName,
  deviceStoreKey,
  parseDeviceCalibration,
  serializeDeviceCalibration,
} from './device-store.ts';
import { storeKey, type KeyValue } from './store.ts';

const want = { format: 'faibot-m1-calibration/1', robotType: 'faibot_m1', servos: M1_DOC_SERVOS };
const doc = buildM1Doc(
  Object.fromEntries(M1_ZERO_SERVOS.map((n, i) => [n, 2040 + i])),
  Object.fromEntries(M1_GRIPPERS.map((g) => [g, { closed: 2048, open: 2900 }])),
);

function memory(): KeyValue & { keys(): string[] } {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
    keys: () => [...m.keys()],
  };
}

describe('kho calibration thiết bị', () => {
  it('khoá riêng, không trùng đường dẫn LeRobot', () => {
    const k = deviceStoreKey(want.format, want.robotType, 'follower', 'follower_a');
    expect(k).toBe(
      'faibotic.device-calibration/faibot-m1-calibration/1/faibot_m1/follower/follower_a.json',
    );
    expect(k).not.toBe(storeKey('follower', 'follower_a'));
    expect(k).not.toContain('robots/so101_follower');
    expect(deviceCalibrationFileName('follower_a', 'faibot_m1')).toBe('follower_a.faibot_m1.json');
  });

  it('ghi rồi đọc lại nguyên vẹn; file hỏng coi như chưa có', () => {
    const kv = memory();
    const st = new DeviceCalibrationStore(kv);
    expect(st.get(want, 'follower', 'follower_a')).toBeNull();
    st.set('follower', 'follower_a', doc);
    expect(st.get(want, 'follower', 'follower_a')).toEqual(doc);
    expect(kv.keys()).toHaveLength(1);
    kv.setItem(kv.keys()[0]!, '{');
    expect(st.get(want, 'follower', 'follower_a')).toBeNull();
  });

  it('chuỗi tất định: servo và trường theo thứ tự tên', () => {
    const a = serializeDeviceCalibration(doc);
    const shuffled = { ...doc, servos: Object.fromEntries(Object.entries(doc.servos).reverse()) };
    expect(serializeDeviceCalibration(shuffled)).toBe(a);
    expect(parseDeviceCalibration(a, want)).toEqual(doc);
  });

  it('từ chối: không JSON, sai định dạng, sai loại tay, thiếu servo, số không hữu hạn, file LeRobot', () => {
    const bad = (t: string) => () => parseDeviceCalibration(t, want);
    expect(bad('x')).toThrow(DeviceCalibrationFileError);
    expect(bad(JSON.stringify({ ...doc, format: 'faibot-m1-calibration/2' }))).toThrow(/định dạng/);
    expect(bad(JSON.stringify({ ...doc, robotType: 'so101_follower' }))).toThrow(/loại tay/);
    const servos = { ...doc.servos };
    delete servos['right_wrist_yaw'];
    expect(bad(JSON.stringify({ ...doc, servos }))).toThrow(/right_wrist_yaw/);
    expect(
      bad(JSON.stringify({ ...doc, servos: { ...doc.servos, lift: { zero: 'a' } } })),
    ).toThrow();
    expect(
      bad(
        JSON.stringify({
          shoulder_pan: { id: 1, drive_mode: 0, homing_offset: 0, range_min: 0, range_max: 4095 },
        }),
      ),
    ).toThrow(/định dạng/);
  });
});
