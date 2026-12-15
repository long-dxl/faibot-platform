// SPDX-License-Identifier: Apache-2.0
// File calibration dạng LeRobot 0.6.1: `draccus.dump(calibration, f, indent=4)` của `Robot._save_calibration`
// cho ra JSON thụt 4 dấu cách, thứ tự trường như dataclass `MotorCalibration`, không xuống dòng cuối file.
// Test đối chiếu với file sinh bằng LeRobot Python (golden-lerobot-0.6.1.json).
import type { ArmRole, LeRobotCalibration, MotorCalibration } from '@faibotic/contracts';

const FIELDS = ['id', 'drive_mode', 'homing_offset', 'range_min', 'range_max'] as const;

/** Chuỗi JSON giống hệt file LeRobot ghi. */
export function serializeCalibration(cal: LeRobotCalibration): string {
  const ordered: Record<string, MotorCalibration> = {};
  for (const [motor, c] of Object.entries(cal)) {
    ordered[motor] = {
      id: c.id,
      drive_mode: c.drive_mode,
      homing_offset: c.homing_offset,
      range_min: c.range_min,
      range_max: c.range_max,
    };
  }
  return JSON.stringify(ordered, null, 4);
}

/** Lỗi đọc file: lý do bằng tiếng Việt để hiện ngay dưới ô chọn file. */
export class CalibrationFileError extends Error {}

/** Đọc file calibration LeRobot; kiểm đủ 5 trường số nguyên cho mỗi motor và có đủ `motors`. */
export function parseCalibration(text: string, motors: readonly string[]): LeRobotCalibration {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new CalibrationFileError('File không phải JSON.');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new CalibrationFileError('File không có dạng { tên khớp: calibration }.');
  }
  const obj = raw as Record<string, unknown>;
  const out: Record<string, MotorCalibration> = {};
  for (const m of motors) {
    const c = obj[m];
    if (typeof c !== 'object' || c === null) throw new CalibrationFileError(`Thiếu khớp ${m}.`);
    const rec = c as Record<string, unknown>;
    for (const f of FIELDS) {
      if (!Number.isInteger(rec[f])) throw new CalibrationFileError(`${m}: thiếu hoặc sai ${f}.`);
    }
    out[m] = {
      id: rec['id'] as number,
      drive_mode: rec['drive_mode'] as number,
      homing_offset: rec['homing_offset'] as number,
      range_min: rec['range_min'] as number,
      range_max: rec['range_max'] as number,
    };
  }
  return out;
}

/** Đường dẫn LeRobot dùng mặc định cho file này (để người dùng chép file vào đúng chỗ). */
export function lerobotCalibrationPath(role: ArmRole, id: string, type?: string): string {
  const dir =
    role === 'leader'
      ? `teleoperators/${type ?? 'so101_leader'}`
      : `robots/${type ?? 'so101_follower'}`;
  return `~/.cache/huggingface/lerobot/calibration/${dir}/${id}.json`;
}

/** Tên file tải về: `<id>.json`, id mặc định theo vai trò. */
export function calibrationFileName(id: string): string {
  return `${id}.json`;
}
