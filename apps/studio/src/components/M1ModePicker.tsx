// SPDX-License-Identifier: Apache-2.0
// Chọn kiểu teleop Faibot M1 (một leader SO-101 lái tay trái, tay phải hoặc hai tay đối xứng), dùng ở màn Teleop và màn
// Ghi dữ liệu; lựa chọn chung giữa hai màn (`runtime/teleop-mode.ts`).
import { M1_MODE_LABEL, M1_TELEOP_MODES } from '../runtime/joint-map.ts';
import { setM1TeleopMode, useM1TeleopMode } from '../runtime/teleop-mode.ts';

export function M1ModePicker({ disabled }: { readonly disabled: boolean }) {
  const mode = useM1TeleopMode();
  return (
    <fieldset className="segmented teleop-mode" disabled={disabled}>
      <legend>Kiểu teleop Faibot M1</legend>
      {M1_TELEOP_MODES.map((k) => (
        <label key={k}>
          <input
            type="radio"
            name="m1-teleop-mode"
            value={k}
            checked={mode === k}
            onChange={() => setM1TeleopMode(k)}
          />
          <span>{M1_MODE_LABEL[k]}</span>
        </label>
      ))}
    </fieldset>
  );
}
