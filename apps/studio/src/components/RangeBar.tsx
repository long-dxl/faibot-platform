// SPDX-License-Identifier: Apache-2.0
// Dải đo của một khớp trên thang thô 0–4095: nền là dải thường gặp (nét đứt), vạch đặc là min–max đã ghi,
// chấm là vị trí hiện tại. Chỉ để nhìn; số liệu đọc được nằm ở các cột bên cạnh.
const MAX = 4095;

const pct = (v: number) => `${Math.min(100, Math.max(0, (v / MAX) * 100)).toFixed(2)}%`;

export function RangeBar({
  min,
  max,
  current,
  typical,
  bad = false,
}: {
  readonly min: number;
  readonly max: number;
  readonly current?: number | undefined;
  readonly typical?: readonly [number, number] | undefined;
  readonly bad?: boolean;
}) {
  return (
    <span className="rangebar" aria-hidden="true">
      {typical ? (
        <span
          className="rangebar-typical"
          style={{ left: pct(typical[0]), width: `calc(${pct(typical[1])} - ${pct(typical[0])})` }}
        />
      ) : null}
      <span
        className={bad ? 'rangebar-fill rangebar-bad' : 'rangebar-fill'}
        style={{ left: pct(min), width: `max(2px, calc(${pct(max)} - ${pct(min)}))` }}
      />
      {current !== undefined ? (
        <span className="rangebar-now" style={{ left: pct(current) }} />
      ) : null}
    </span>
  );
}
