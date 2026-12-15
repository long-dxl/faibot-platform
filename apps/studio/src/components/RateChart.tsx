// SPDX-License-Identifier: Apache-2.0
// Đồ thị tần số vòng lặp và jitter p95 theo thời gian (1 mẫu/giây từ `runtime.tick`). SVG thuần, không
// thêm thư viện. Số hiện tại ghi bằng chữ bên cạnh để đọc được không cần nhìn đồ thị.
import type { TickSample } from '../runtime/studio.ts';
import { fmt } from '../i18n/ui.vi.ts';

const W = 600;
const H = 120;

function path(values: readonly number[], max: number, n: number): string {
  if (values.length === 0) return '';
  const step = W / Math.max(1, n - 1);
  const x0 = W - (values.length - 1) * step;
  return values
    .map((v, i) => {
      const y = H - (Math.min(v, max) / max) * (H - 8) - 4;
      return `${i === 0 ? 'M' : 'L'}${(x0 + i * step).toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
}

export function RateChart({
  ticks,
  targetHz,
}: {
  readonly ticks: readonly TickSample[];
  readonly targetHz: number;
}) {
  const last = ticks.at(-1);
  const N = 60;
  const recent = ticks.slice(-N);
  const hzMax = targetHz * 1.5;
  const jitMax = Math.max(10, ...recent.map((t) => t.jitterP95Ms));
  const targetY = H - (targetHz / hzMax) * (H - 8) - 4;
  const summary = last
    ? `Tần số ${fmt(last.hz)} Hz, mục tiêu ${targetHz} Hz; jitter p95 ${fmt(last.jitterP95Ms)} ms.`
    : 'Chưa có số đo: bắt đầu teleop để xem tần số vòng lặp.';
  return (
    <section className="card rate" aria-labelledby="rate-title">
      <h3 id="rate-title">Vòng điều khiển</h3>
      <dl className="stats" data-testid="rate-stats">
        <div>
          <dt>Tần số</dt>
          <dd data-testid="rate-hz">{last ? `${fmt(last.hz)} Hz` : '–'}</dd>
        </div>
        <div>
          <dt>Jitter p95</dt>
          <dd data-testid="rate-jitter">{last ? `${fmt(last.jitterP95Ms)} ms` : '–'}</dd>
        </div>
        <div>
          <dt>Trễ leader → follower p95</dt>
          <dd>{last?.latencyP95Ms != null ? `${fmt(last.latencyP95Ms)} ms` : '–'}</dd>
        </div>
        <div>
          <dt>Lỗi bus</dt>
          <dd>{last ? `${fmt(last.busErrorRate * 100)}%` : '–'}</dd>
        </div>
      </dl>
      <svg
        className="chart"
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`Đồ thị 60 giây gần nhất. ${summary}`}
      >
        <line className="chart-target" x1="0" x2={W} y1={targetY} y2={targetY} />
        <path
          className="chart-hz"
          d={path(
            recent.map((t) => t.hz),
            hzMax,
            N,
          )}
        />
        <path
          className="chart-jitter"
          d={path(
            recent.map((t) => t.jitterP95Ms),
            jitMax,
            N,
          )}
        />
      </svg>
      <p className="legend">
        <span className="legend-hz">Tần số (Hz)</span>
        <span className="legend-jitter">Jitter p95 (ms, thang 0–{fmt(jitMax, 0)})</span>
        <span className="legend-target">Mục tiêu {targetHz} Hz</span>
      </p>
    </section>
  );
}
