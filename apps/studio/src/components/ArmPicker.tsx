// SPDX-License-Identifier: Apache-2.0
// Chọn tay đang làm việc (leader hoặc follower) trong số các tay đã kết nối. Nhóm radio gốc: mũi tên
// trái/phải đổi lựa chọn, Tab đi tiếp.
import type { ArmRole } from '@faibotic/contracts';
import { ROLE_LABEL } from '../i18n/ui.vi.ts';

export function ArmPicker({
  roles,
  value,
  onChange,
  disabled = false,
  name,
}: {
  readonly roles: readonly ArmRole[];
  readonly value: ArmRole;
  readonly onChange: (r: ArmRole) => void;
  readonly disabled?: boolean;
  readonly name: string;
}) {
  return (
    <fieldset className="segmented" disabled={disabled}>
      <legend className="sr-only">Chọn tay máy</legend>
      {(['follower', 'leader'] as const).map((r) => (
        <label key={r} className={roles.includes(r) ? undefined : 'is-off'}>
          <input
            type="radio"
            name={name}
            value={r}
            checked={value === r}
            disabled={!roles.includes(r)}
            onChange={() => onChange(r)}
          />
          <span>
            {ROLE_LABEL[r]}
            {roles.includes(r) ? null : <span className="sr-only"> (chưa kết nối)</span>}
          </span>
        </label>
      ))}
    </fieldset>
  );
}
