// SPDX-License-Identifier: Apache-2.0
// Calibrate Faibot M1 kiểu thiết bị (PLAN 3.15 C.3, TM.5) trên bus ảo: kiểm 20 servo, đo zero 14 servo quay ở tư thế
// chuẩn, ghi biên độ hai kẹp, ra file `faibot-m1-calibration/1`; sai tư thế bị từ chối. `useDeviceCalibration` tự kiểm
// file trước khi đọc servo, giữ bản cũ khi lỗi.
import type { DeviceCalibrationDoc } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import {
  defaultM1Calibration,
  defaultM1CalibrationDoc,
  m1CalibratedServos,
  M1_GRIPPER_SERVOS,
  M1_JOINTS,
  M1_POSES,
  m1RevoluteServos,
  m1CalibrationFromDoc,
  m1SiToUser,
  validateM1CalibrationDoc,
  type M1Calibration,
  type M1ServoCal,
} from '../src/plugins/m1/index.ts';
import { RAD, setup, writesOf } from './m1-setup.test.ts';

const HOME = M1_POSES['home']!;

/** Robot "thật" trên bus ảo: mỗi servo quay lệch lắp ráp vài chục bước, kẹp đóng 2000, mở 2900. */
function truth(): M1Calibration {
  const base = defaultM1Calibration(true);
  const out: Record<string, M1ServoCal> = {};
  m1RevoluteServos(true).forEach((n, i) => {
    const c = base[n] as Extract<M1ServoCal, { kind: 'revolute' }>;
    out[n] = { kind: 'revolute', zero: 2048 + ((i * 37) % 150) - 70, sign: c.sign };
  });
  for (const n of M1_GRIPPER_SERVOS) out[n] = { kind: 'gripper', closed: 2000, open: 2900 };
  out['lift'] = base['lift']!;
  return out;
}

async function rig(pose: Readonly<Record<string, number>> = { ...HOME, lift: 0.05 }) {
  const t = truth();
  const r = await setup({ calibration: null, truth: t, pose });
  return { ...r, truth: t };
}

/** Chạy bước gripper_range: lần đọc đầu thì đóng hai kẹp về `closedRaw`, lần thứ ba thì dừng. */
async function recordGrippers(
  r: Awaited<ReturnType<typeof rig>>,
  closedRaw: number | null,
): Promise<void> {
  let calls = 0;
  await r.plugin.calibration.runStep(r.dev, 'gripper_range', {
    onRange: () => {
      calls++;
      if (calls === 1 && closedRaw !== null)
        for (const g of M1_GRIPPER_SERVOS) r.servo(g).setActual(closedRaw);
      if (calls === 3) void r.plugin.calibration.stopRecording(r.dev);
    },
  });
}

describe('TM.5 quy trình calibrate M1', () => {
  it('TM.5a prepare → zero → gripper_range → finishDevice: file đúng định dạng, zero trùng độ lệch lắp ráp, không ghi EEPROM', async () => {
    const r = await rig();
    const cal = r.plugin.calibration;
    for (const s of r.vbus.servos) s.setRaw('Torque_Enable', 1);
    await cal.runStep(r.dev, 'prepare');
    expect(r.vbus.servos.every((s) => s.getRaw('Torque_Enable') === 0)).toBe(true);
    await cal.runStep(r.dev, 'zero');
    await recordGrippers(r, 2000);
    const doc = await cal.finishDevice!(r.dev);
    expect(doc.format).toBe('faibot-m1-calibration/1');
    expect(doc.robotType).toBe('faibot_m1');
    expect(Object.keys(doc.servos)).toEqual([...m1CalibratedServos(true)]);
    expect(Object.keys(doc.servos)).toHaveLength(19);
    for (const n of m1RevoluteServos(true)) {
      const t = r.truth[n] as Extract<M1ServoCal, { kind: 'revolute' }>;
      expect(doc.servos[n], n).toEqual({ zero: t.zero, sign: t.sign });
    }
    for (const g of M1_GRIPPER_SERVOS) expect(doc.servos[g]).toEqual({ closed: 2000, open: 2900 });
    expect(doc.servos['lift']).toEqual(defaultM1CalibrationDoc(true).servos['lift']);
    expect(cal.validateDevice!(doc)).toEqual([]);
    expect(structuredClone(doc)).toEqual(doc);
    // không ghi EEPROM (địa chỉ < 40) lúc calibrate
    expect(writesOf(r.vbus.received).filter((w) => w.address < 40)).toEqual([]);
    // thiết bị dùng luôn bản này
    expect(r.dev.deviceCalibration).toEqual(doc);
    const s = await r.dev.readState();
    for (const j of M1_JOINTS) {
      if (j === 'lift' || j.endsWith('_gripper')) continue;
      expect(Math.abs(s[`${j}.pos`]! - m1SiToUser(j, HOME[j]!)), j).toBeLessThanOrEqual(360 / 4096);
    }
    expect(s['left_gripper.pos']).toBeCloseTo(0, 6);
  });

  it('TM.5b sai tư thế chuẩn (vai trái ở 0° thay vì −80°) bị từ chối, phiên giữ, đặt đúng thì đo lại được', async () => {
    const r = await rig({ ...HOME, left_shoulder: 0, lift: 0.26 });
    const cal = r.plugin.calibration;
    await cal.runStep(r.dev, 'prepare');
    const e = (await cal.runStep(r.dev, 'zero').catch((x: unknown) => x)) as {
      code: string;
      detail: { motor: string };
    };
    expect(e.code).toBe('hal.calibration_invalid');
    expect(e.detail.motor.split(',').sort()).toEqual(['left_shoulder', 'left_shoulder_b']);
    // chưa qua bước zero thì không ghi biên độ kẹp được
    await expect(cal.runStep(r.dev, 'gripper_range')).rejects.toMatchObject({
      code: 'hal.calibration_invalid',
    });
    const ta = r.truth['left_shoulder'] as Extract<M1ServoCal, { kind: 'revolute' }>;
    const tb = r.truth['left_shoulder_b'] as Extract<M1ServoCal, { kind: 'revolute' }>;
    const k = 4096 / (2 * Math.PI);
    r.servo('left_shoulder').setActual(ta.zero + Math.round(ta.sign * HOME['left_shoulder']! * k));
    r.servo('left_shoulder_b').setActual(
      tb.zero + Math.round(tb.sign * HOME['left_shoulder']! * k),
    );
    await cal.runStep(r.dev, 'zero');
    await recordGrippers(r, 2000);
    const doc = await cal.finishDevice!(r.dev);
    expect(doc.servos['left_shoulder']).toEqual({ zero: ta.zero, sign: 1 });
  });

  it('TM.5c servo lắp lệch răng (zero cách 2048 quá 15°) bị từ chối; đúng 15° thì nhận', async () => {
    const t = truth();
    const lim = Math.floor((15 * 4096) / 360);
    const over: M1Calibration = {
      ...t,
      right_wrist_roll: { kind: 'revolute', zero: 2048 + lim + 1, sign: 1 },
    };
    const r = await setup({ calibration: null, truth: over, pose: { ...HOME, lift: 0.05 } });
    await r.plugin.calibration.runStep(r.dev, 'prepare');
    await expect(r.plugin.calibration.runStep(r.dev, 'zero')).rejects.toMatchObject({
      code: 'hal.calibration_invalid',
      detail: { motor: 'right_wrist_roll' },
    });
    const edge: M1Calibration = {
      ...t,
      right_wrist_roll: { kind: 'revolute', zero: 2048 - lim, sign: 1 },
    };
    const ok = await setup({ calibration: null, truth: edge, pose: { ...HOME, lift: 0.05 } });
    await ok.plugin.calibration.runStep(ok.dev, 'prepare');
    await ok.plugin.calibration.runStep(ok.dev, 'zero');
  });

  it('TM.5d kiểm đủ 20 servo: bánh xe thiếu thì hal.motor_missing; servo STS3215 sai model thì hal.wrong_model', async () => {
    const miss = await setup({ calibration: null, bus: { faults: [{ kind: 'drop', id: 14 }] } });
    await expect(miss.plugin.calibration.runStep(miss.dev, 'prepare')).rejects.toMatchObject({
      code: 'hal.motor_missing',
      detail: { motor: 'wheel_1' },
    });
    const wrong = await setup({ calibration: null });
    wrong.servo('left_wrist_flex').setRaw('Model_Number', 2825);
    await expect(wrong.plugin.calibration.runStep(wrong.dev, 'prepare')).rejects.toMatchObject({
      code: 'hal.wrong_model',
      detail: { motor: 'left_wrist_flex' },
    });
  });

  it('TM.5e kẹp chưa mở/đóng hết thì finishDevice từ chối, phiên còn; ghi lại biên độ thì xong', async () => {
    const r = await rig();
    const cal = r.plugin.calibration;
    await cal.runStep(r.dev, 'prepare');
    await cal.runStep(r.dev, 'zero');
    await recordGrippers(r, null);
    await expect(cal.finishDevice!(r.dev)).rejects.toMatchObject({
      code: 'hal.calibration_invalid',
    });
    expect(r.dev.deviceCalibration).toBeNull();
    await recordGrippers(r, 2000);
    await cal.finishDevice!(r.dev);
    expect(r.dev.deviceCalibration).not.toBeNull();
  });

  it('TM.5f huỷ không ghi gì, giữ calibration đang dùng; sai thứ tự bước bị từ chối; ngắt kết nối dừng vòng ghi', async () => {
    const r = await setup({ pose: { ...HOME, lift: 0.05 } });
    const cal = r.plugin.calibration;
    const before = r.dev.deviceCalibration;
    await expect(cal.runStep(r.dev, 'zero')).rejects.toMatchObject({
      code: 'hal.calibration_invalid',
    });
    await cal.runStep(r.dev, 'prepare');
    await expect(cal.runStep(r.dev, 'prepare')).rejects.toMatchObject({
      code: 'hal.calibration_invalid',
    });
    const from = r.vbus.received.length;
    await cal.cancel(r.dev);
    expect(r.vbus.received.length).toBe(from);
    expect(r.dev.deviceCalibration).toEqual(before);
    await cal.runStep(r.dev, 'prepare');
    await cal.runStep(r.dev, 'zero');
    const rec = cal.runStep(r.dev, 'gripper_range');
    await r.dev.disconnect();
    await rec.catch(() => undefined);
    await expect(cal.finishDevice!(r.dev)).rejects.toMatchObject({
      code: 'hal.calibration_invalid',
    });
  });
});

describe('useDeviceCalibration: tự kiểm file trước khi đọc servo, giữ bản cũ khi lỗi', () => {
  const good = () => defaultM1CalibrationDoc(true);
  const edit = (f: (servos: Record<string, Record<string, number>>) => void) => {
    const d = structuredClone(good()) as {
      servos: Record<string, Record<string, number>>;
    } & DeviceCalibrationDoc;
    f(d.servos);
    return d;
  };
  const invalid: [string, unknown][] = [
    ['format', { ...good(), format: 'faibot-m1-calibration/2' }],
    ['robotType', { ...good(), robotType: 'so101_follower' }],
    ['servos null', { ...good(), servos: null }],
    ['doc null', null],
    ['thiếu servo', edit((s) => delete s['right_elbow_b'])],
    ['servo lạ (bánh xe)', edit((s) => (s['wheel_0'] = { zero: 2048, sign: 1 }))],
    ['zero NaN', edit((s) => (s['left_pan']!['zero'] = Number.NaN))],
    ['zero không nguyên', edit((s) => (s['left_pan']!['zero'] = 2048.5))],
    ['zero lệch 2048 quá 15°', edit((s) => (s['left_pan']!['zero'] = 2048 + 171))],
    ['sign 0', edit((s) => (s['left_pan']!['sign'] = 0))],
    ['cặp cùng dấu', edit((s) => (s['left_elbow_b']!['sign'] = 1))],
    [
      'dấu khác SDK (cả cặp đảo)',
      edit((s) => {
        s['right_shoulder']!['sign'] = -1;
        s['right_shoulder_b']!['sign'] = 1;
      }),
    ],
    ['dấu khác SDK (servo đơn)', edit((s) => (s['left_wrist_roll']!['sign'] = -1))],
    ['khoá thừa', edit((s) => (s['left_pan']!['offset'] = 0))],
    ['kẹp hẹp', edit((s) => (s['left_gripper']!['open'] = 2100))],
    ['kẹp ngoài 0–4095', edit((s) => (s['left_gripper']!['open'] = 5000))],
    ['lift countsPerM 0', edit((s) => (s['lift']!['countsPerM'] = 0))],
    ['lift offsetM ngoài hành trình', edit((s) => (s['lift']!['offsetM'] = 1))],
    ['lift zero vô cực', edit((s) => (s['lift']!['zero'] = Number.POSITIVE_INFINITY))],
  ];

  it.each(invalid)(
    '%s: hal.calibration_invalid, không gói nào ra bus, bản cũ giữ nguyên',
    async (_n, doc) => {
      const { dev, vbus } = await setup();
      const before = dev.deviceCalibration;
      expect(validateM1CalibrationDoc(doc, true).length).toBeGreaterThan(0);
      const from = vbus.received.length;
      await expect(dev.useDeviceCalibration(doc as DeviceCalibrationDoc)).rejects.toMatchObject({
        code: 'hal.calibration_invalid',
      });
      expect(vbus.received.length).toBe(from);
      expect(dev.deviceCalibration).toEqual(before);
      // chưa có bản nào thì vẫn chưa có
      const none = await setup({ calibration: null });
      await expect(
        none.dev.useDeviceCalibration(doc as DeviceCalibrationDoc),
      ).rejects.toMatchObject({
        code: 'hal.calibration_invalid',
      });
      expect(none.dev.deviceCalibration).toBeNull();
    },
  );

  it('file hợp lệ nhưng cặp lệch khi đọc lại theo file mới: hal.calibration_mismatch, bản cũ giữ nguyên', async () => {
    const { dev } = await setup();
    const before = dev.deviceCalibration;
    const doc = edit((s) => (s['right_shoulder_b']!['zero'] = 2048 + 60));
    expect(validateM1CalibrationDoc(doc, true)).toEqual([]);
    await expect(dev.useDeviceCalibration(doc)).rejects.toMatchObject({
      code: 'hal.calibration_mismatch',
      detail: { motor: 'right_shoulder' },
    });
    expect(dev.deviceCalibration).toEqual(before);
  });

  it('đang bật torque: hal.torque_on, không ghi gì, bản cũ giữ nguyên', async () => {
    const { dev, vbus } = await setup();
    await dev.setTorque(true);
    const before = dev.deviceCalibration;
    const from = vbus.received.length;
    const doc = edit((s) => (s['left_pan']!['zero'] = 2060));
    await expect(dev.useDeviceCalibration(doc)).rejects.toMatchObject({ code: 'hal.torque_on' });
    expect(writesOf(vbus.received, from)).toEqual([]);
    expect(dev.deviceCalibration).toEqual(before);
    await dev.setTorque(false);
    await dev.useDeviceCalibration(doc);
    expect(dev.deviceCalibration).toEqual(doc);
  });

  it('file hợp lệ: dùng ngay, chỉ đọc (không ghi gì), getter trả bản sao', async () => {
    const { dev, vbus } = await setup({ calibration: null });
    const doc = good();
    await dev.useDeviceCalibration(doc);
    expect(writesOf(vbus.received)).toEqual([]);
    expect(dev.deviceCalibration).toEqual(doc);
    expect(dev.deviceCalibration).not.toBe(doc);
    expect(m1CalibrationFromDoc(doc, true)).toEqual(defaultM1Calibration(true));
    const s = await dev.readState();
    expect(s['left_shoulder.pos']).toBeCloseTo(HOME['left_shoulder']! / RAD, 0);
  });
});
