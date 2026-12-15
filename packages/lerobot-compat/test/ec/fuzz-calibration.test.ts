// SPDX-License-Identifier: Apache-2.0
// Mẫu fuzz cho đầu vào JSON (dùng tooling/ec/fuzz.ts): file calibration LeRobot 0.6.1 qua `parseCalibrationJson`.
// Bất biến mỗi ca: trả calibration hợp lệ hoặc ném `CalibrationFormatError`; không crash; không làm bẩn prototype;
// đọc được thì ghi lại rồi đọc lại phải trùng (không mất motor nào).
import { describe, expect, it } from 'vitest';
import { byName, ec, fuzzParams, noCrash, prototypeGuard } from '../../../../tooling/ec/index.ts';
import { fc, jsonTextMutant } from '../../../../tooling/ec/fuzz.ts';
import { v0_6_1 } from '../../src/index.ts';

const { parseCalibrationJson, formatCalibrationJson } = v0_6_1;

const VALID = {
  shoulder_pan: { id: 1, drive_mode: 0, homing_offset: -1470, range_min: 758, range_max: 3292 },
  shoulder_lift: { id: 2, drive_mode: 0, homing_offset: 157, range_min: 612, range_max: 3401 },
  gripper: { id: 6, drive_mode: 0, homing_offset: 1407, range_min: 2031, range_max: 3476 },
};

const accept = byName('CalibrationFormatError');

describe('EC.F.4 (mẫu fuzz JSON): file calibration', () => {
  it(
    ec(
      'EC.F.4',
      'parseCalibrationJson: 10.000 ca đột biến, 0 crash, prototype sạch, đọc được thì định dạng lại trùng',
    ),
    () => {
      fc.assert(
        fc.property(jsonTextMutant(VALID), (text) => {
          const clean = prototypeGuard();
          const out = noCrash(() => parseCalibrationJson(text), accept);
          clean();
          if (!out.ok) return;
          for (const m of Object.values(out.value)) {
            for (const v of Object.values(m)) expect(Number.isSafeInteger(v)).toBe(true);
          }
          // Định dạng lại rồi đọc lại phải trùng; khoá nguy hiểm tách ra ca hồi quy riêng bên dưới.
          if (/"__proto__"\s*:/.test(text)) return;
          expect(parseCalibrationJson(formatCalibrationJson(out.value))).toEqual(out.value);
        }),
        fuzzParams('EC.F.4'),
      );
    },
  );

  // Lỗi sản phẩm fuzz tìm ra (24/11/2026), giữ làm ca hồi quy: motor tên "__proto__" từng được nhận nhưng mất khỏi
  // kết quả. Nay bị từ chối bằng `CalibrationFormatError`, prototype không bị đổi.
  it(
    ec('EC.F.4', 'motor tên "__proto__" bị từ chối bằng CalibrationFormatError, prototype sạch'),
    () => {
      const text = JSON.stringify({ ...VALID }).replace('"gripper"', '"__proto__"');
      const clean = prototypeGuard();
      let err: unknown = null;
      try {
        parseCalibrationJson(text);
      } catch (e) {
        err = e;
      }
      clean();
      expect(accept(err)).toBe(true);
      expect((err as Error).message).toContain('__proto__');
    },
  );
});
