// SPDX-License-Identifier: Apache-2.0
// EC.F.4 (hai bộ đọc của Studio): `parseCalibration` (file LeRobot) và `parseDeviceCalibration` (file riêng
// faibot-m1-calibration/1), cùng kho `DeviceCalibrationStore` đọc lại từ localStorage. Bất biến: chỉ ném lỗi có kiểu
// (`CalibrationFileError`, `DeviceCalibrationFileError`), không làm bẩn prototype, đọc được thì ghi rồi đọc lại trùng,
// kho đọc file hỏng thì trả `null`, không ném.
import { describe, expect, it, vi } from 'vitest';
import { ec, fuzzParams, noCrash, prototypeGuard } from '../../../../tooling/ec/index.ts';
import { fc, jsonTextMutant } from '../../../../tooling/ec/fuzz.ts';
import { buildM1Doc, M1_DOC_SERVOS, M1_GRIPPERS, M1_ZERO_SERVOS } from '../runtime/fake-m1.ts';
import { MOTORS } from '../runtime/motors.ts';
import {
  DeviceCalibrationFileError,
  DeviceCalibrationStore,
  deviceStoreKey,
  parseDeviceCalibration,
  serializeDeviceCalibration,
} from './device-store.ts';
import { CalibrationFileError, parseCalibration, serializeCalibration } from './file.ts';
import { LEROBOT_0_6_1_GOLDEN } from './golden.ts';
import type { KeyValue } from './store.ts';

// Mỗi đích 10.000 ca: trên máy chậm vượt hạn 5 s mặc định.
vi.setConfig({ testTimeout: 30_000 });

const want = { format: 'faibot-m1-calibration/1', robotType: 'faibot_m1', servos: M1_DOC_SERVOS };
const DOC = buildM1Doc(
  Object.fromEntries(M1_ZERO_SERVOS.map((n, i) => [n, 2040 + i])),
  Object.fromEntries(M1_GRIPPERS.map((g) => [g, { closed: 2048, open: 2900 }])),
);
const LEROBOT = JSON.parse(LEROBOT_0_6_1_GOLDEN) as unknown;

describe('EC.F.4 (fuzz JSON, bộ đọc Studio): file calibration', () => {
  it(
    ec(
      'EC.F.4',
      'parseCalibration (LeRobot): 10.000 ca đột biến, 0 crash, đọc được thì ghi lại đọc lại trùng',
    ),
    () => {
      fc.assert(
        fc.property(jsonTextMutant(LEROBOT), (text) => {
          const clean = prototypeGuard();
          const out = noCrash(
            () => parseCalibration(text, MOTORS),
            (e) => e instanceof CalibrationFileError,
          );
          clean();
          if (!out.ok) return;
          for (const m of MOTORS) {
            for (const v of Object.values(out.value[m]!)) expect(Number.isInteger(v)).toBe(true);
          }
          expect(parseCalibration(serializeCalibration(out.value), MOTORS)).toEqual(out.value);
        }),
        fuzzParams('EC.F.4'),
      );
    },
  );

  it(
    ec(
      'EC.F.4',
      'parseDeviceCalibration (faibot-m1-calibration/1): 10.000 ca đột biến, 0 crash, số hữu hạn, khứ hồi',
    ),
    () => {
      fc.assert(
        fc.property(jsonTextMutant(DOC), (text) => {
          const clean = prototypeGuard();
          const out = noCrash(
            () => parseDeviceCalibration(text, want),
            (e) => e instanceof DeviceCalibrationFileError,
          );
          clean();
          if (!out.ok) return;
          for (const s of Object.values(out.value.servos)) {
            for (const v of Object.values(s)) expect(Number.isFinite(v)).toBe(true);
          }
          for (const n of want.servos) expect(out.value.servos[n]).toBeDefined();
          expect(parseDeviceCalibration(serializeDeviceCalibration(out.value), want)).toEqual(
            out.value,
          );
        }),
        fuzzParams('EC.F.4'),
      );
    },
  );

  it(
    ec(
      'EC.F.4',
      'DeviceCalibrationStore.get / hasUnreadable: 5.000 nội dung localStorage đột biến không bao giờ ném',
    ),
    () => {
      fc.assert(
        fc.property(jsonTextMutant(DOC), (text) => {
          const m = new Map<string, string>();
          const kv: KeyValue = {
            getItem: (k) => m.get(k) ?? null,
            setItem: (k, v) => void m.set(k, v),
            removeItem: (k) => void m.delete(k),
          };
          m.set(deviceStoreKey(want.format, want.robotType, 'follower', 'a'), text);
          const st = new DeviceCalibrationStore(kv);
          const doc = noCrash(
            () => st.get(want, 'follower', 'a'),
            () => false,
          );
          const un = noCrash(
            () => st.hasUnreadable(want, 'follower', 'a'),
            () => false,
          );
          if (doc.ok && un.ok) expect(un.value).toBe(text !== '' && doc.value === null);
        }),
        fuzzParams('EC.F.4', 0.5),
      );
    },
  );

  // Lỗi sản phẩm fuzz tìm ra (25/11/2026), đã sửa trong lane này: servo tên "__proto__" từng được nhận rồi mất.
  const wrap = (servos: string) =>
    `{"format":"${want.format}","robotType":"${want.robotType}","servos":${servos}}`;

  it(
    ec('EC.F.4', 'servo "__proto__" bị từ chối bằng DeviceCalibrationFileError, prototype sạch'),
    () => {
      const clean = prototypeGuard();
      expect(() =>
        parseDeviceCalibration(wrap('{"__proto__":{"b":7}}'), { ...want, servos: ['b'] }),
      ).toThrow(DeviceCalibrationFileError);
      clean();
    },
  );

  it(ec('EC.F.4', 'trường "__proto__" trong servo bị từ chối'), () => {
    expect(() =>
      parseDeviceCalibration(wrap('{"a":{"__proto__":5}}'), { ...want, servos: [] }),
    ).toThrow(DeviceCalibrationFileError);
  });

  it(
    ec('EC.F.4', 'servo bắt buộc tên "constructor" không được coi là có khi file không khai'),
    () => {
      expect(() =>
        parseDeviceCalibration(wrap('{}'), { ...want, servos: ['constructor'] }),
      ).toThrow(DeviceCalibrationFileError);
    },
  );
});
