// SPDX-License-Identifier: Apache-2.0
// Giữ cảnh báo ngắt nguồn (`estopIncomplete`, `unplugPower`) qua lần tải lại trang: tải lại tạo control.worker mới,
// runtime mới không biết servo của lần trước còn giữ lực, nên cảnh báo phải còn tới khi dừng khẩn xác nhận lại.
// Chỉ lưu các trường băng báo dùng (mã lỗi, tay, motor, `sent`, `action`, tay đã ngắt); không lưu `message` hay
// `detail` khác. sessionStorage của tab: hết khi đóng tab, không sang tab khác.
import {
  ERROR_DOMAINS,
  type ArmRole,
  type ContractError,
  type ErrorCode,
} from '@faibotic/contracts';
import { estopIncompleteInfo } from './estop-report.ts';

export interface UnplugWarnings {
  readonly estopIncomplete: ContractError | null;
  readonly unplugPower: ContractError | null;
}

export interface UnplugMemory {
  load(): UnplugWarnings | null;
  save(w: UnplugWarnings): void;
}

export const UNPLUG_MEMORY_KEY = 'studio-unplug-warning';

/** Các khoá `detail` băng báo đọc (`estop-report.ts`, `needsUnplug`). */
const KEPT = ['roles', 'role', 'motors', 'sent', 'action', 'disconnected'] as const;
/**
 * Danh sách tay, motor: chữ thường, số, `_`, `.`, `:`, `,` (tên vai, tên motor SO-101, tên servo Faibot M1). Trần độ dài
 * đủ cho follower M1 20 servo cộng leader SO-101 6 motor dạng `vai.servo` (542 ký tự); 400 cũ làm rơi mất danh sách
 * servo của M1 khi tải lại trang.
 */
const LIST = /^[a-z0-9_.:,]{0,1024}$/;
const CODE = /^[a-z]+\.[a-z0-9_]{1,64}$/;

const isCode = (v: unknown): v is ErrorCode =>
  typeof v === 'string' &&
  CODE.test(v) &&
  (ERROR_DOMAINS as readonly string[]).includes(v.slice(0, v.indexOf('.')));

/** Bản gọn của một lỗi để lưu: mã và các khoá `detail` cần cho băng báo; giá trị lạ bị bỏ. */
export function slimWarning(e: Pick<ContractError, 'code' | 'detail'>): ContractError | null {
  if (!isCode(e.code)) return null;
  const detail: Record<string, string | boolean> = {};
  for (const k of KEPT) {
    const v = e.detail?.[k];
    if (k === 'sent') {
      if (typeof v === 'boolean') detail[k] = v;
    } else if (typeof v === 'string' && LIST.test(v)) detail[k] = v;
  }
  return { code: e.code, message: '', detail };
}

function readOne(v: unknown): ContractError | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as { code?: unknown; detail?: unknown };
  if (!isCode(o.code)) return null;
  const d =
    typeof o.detail === 'object' && o.detail !== null
      ? (o.detail as Readonly<Record<string, string | number | boolean>>)
      : undefined;
  return slimWarning({ code: o.code, ...(d ? { detail: d } : {}) });
}

/** Đọc chuỗi đã lưu; sai dạng thì `null`. `unplugPower` phải còn `action = 'unplug_power'`. */
export function parseWarnings(raw: string | null): UnplugWarnings | null {
  if (raw === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null) return null;
  const o = v as { estopIncomplete?: unknown; unplugPower?: unknown };
  const estop = readOne(o.estopIncomplete);
  const unplug = readOne(o.unplugPower);
  const w: UnplugWarnings = {
    estopIncomplete: estop?.code === 'runtime.estop_incomplete' ? estop : null,
    unplugPower: unplug?.detail?.['action'] === 'unplug_power' ? unplug : null,
  };
  return w.estopIncomplete || w.unplugPower ? w : null;
}

/** Bộ nhớ trên một `Storage` (sessionStorage của tab). Lỗi đọc/ghi (chế độ riêng tư, đầy) thì bỏ qua. */
export function storageMemory(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
): UnplugMemory {
  return {
    load() {
      try {
        return parseWarnings(storage.getItem(UNPLUG_MEMORY_KEY));
      } catch {
        return null;
      }
    },
    save(w) {
      try {
        const estopIncomplete = w.estopIncomplete ? slimWarning(w.estopIncomplete) : null;
        const unplugPower = w.unplugPower ? slimWarning(w.unplugPower) : null;
        if (estopIncomplete || unplugPower) {
          storage.setItem(UNPLUG_MEMORY_KEY, JSON.stringify({ estopIncomplete, unplugPower }));
        } else storage.removeItem(UNPLUG_MEMORY_KEY);
      } catch {
        // Không lưu được thì cảnh báo vẫn còn trong bộ nhớ của trang này.
      }
    },
  };
}

/** Bộ nhớ mặc định: sessionStorage khi chạy trong trình duyệt; ngoài trình duyệt (test) thì không có. */
export function defaultUnplugMemory(): UnplugMemory | null {
  if (typeof window === 'undefined') return null;
  try {
    return storageMemory(window.sessionStorage);
  } catch {
    return null;
  }
}

const ALL_ROLES: readonly ArmRole[] = ['leader', 'follower'];

/**
 * Các vai một cảnh báo ngắt nguồn nói tới (tay, motor, tay đã ngắt). Không nêu vai nào thì coi như mọi vai: không
 * biết tay nào còn giữ lực thì phải kiểm cả hai.
 */
export function warnedRoles(e: Pick<ContractError, 'detail'>): ArmRole[] {
  const roles = estopIncompleteInfo(e).arms.map((a) => a.role);
  return roles.length > 0 ? roles : [...ALL_ROLES];
}

/** Thu hẹp cảnh báo về các vai `keep` (vai đã được dừng khẩn xác nhận tắt thì bỏ khỏi tay, motor, tay đã ngắt). */
export function narrowWarning(e: ContractError, keep: readonly ArmRole[]): ContractError {
  const d = e.detail ?? {};
  const inKeep = (r: string) => (keep as readonly string[]).includes(r);
  const single = typeof d['role'] === 'string' ? d['role'] : undefined;
  const motors = (typeof d['motors'] === 'string' ? d['motors'].split(',') : [])
    .map((m) => m.trim())
    .filter((m) => {
      if (m.length === 0) return false;
      const cut = m.search(/[.:]/);
      return cut < 0 ? single !== undefined && inKeep(single) : inKeep(m.slice(0, cut));
    });
  const gone =
    typeof d['disconnected'] === 'string' ? d['disconnected'].split(',').filter(inKeep) : [];
  const detail: Record<string, string | number | boolean> = { ...d, roles: keep.join(',') };
  delete detail['role'];
  if (single !== undefined && inKeep(single)) detail['role'] = single;
  if (motors.length > 0) detail['motors'] = motors.join(',');
  else delete detail['motors'];
  if (gone.length > 0) detail['disconnected'] = gone.join(',');
  else delete detail['disconnected'];
  return { ...e, detail };
}
