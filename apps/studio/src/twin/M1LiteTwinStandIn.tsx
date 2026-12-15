// SPDX-License-Identifier: Apache-2.0
// Chỗ giữ twin của Faibot M1 bản gọn: GLB v0.5 chưa có (lane m1lite-assets chờ CAD v0.5), nên khe twin hiện sơ đồ 2D
// tạm từ số runtime gửi về: mũi tên vận tốc đế nhìn từ trên xuống và thanh độ cao lift. Khi có GLB v0.5 thì thay file
// này bằng cảnh 3D theo cùng mẫu `M1TwinView.tsx` (chữ ký `mountM1Twin`), không đổi màn Teleop.
import { useId, useState } from 'react';
import { fmt } from '../i18n/ui.vi.ts';
import { partsOf, twinJoints } from '../runtime/m1lite.ts';
import { studio, useStudio } from '../runtime/use-studio.ts';

/** Độ cao lift tối đa vẽ trên thanh, mm (giới hạn thật lấy từ `capabilities.lift`). */
function liftMax(maxMm: number | undefined): number {
  return maxMm !== undefined && maxMm > 0 ? maxMm : 600;
}

export function M1LiteTwinStandIn() {
  const values = useStudio((s) => s.joints.follower?.values);
  const desc = useStudio((s) => s.devices.follower);
  const x = values?.['x.vel'] ?? 0;
  const y = values?.['y.vel'] ?? 0;
  const theta = values?.['theta.vel'] ?? 0;
  const h = values?.['lift_axis.height_mm'];
  const max = liftMax(desc?.capabilities.lift?.maxMm);
  // Mũi tên: 0,3 m/s dài bằng bán kính vòng đế. Tiến (x) hướng lên, sang trái (y) hướng trái.
  const scale = 40 / 0.3;
  const ax = 60 - y * scale;
  const ay = 60 - x * scale;
  const frac = h === undefined ? 0 : Math.min(1, Math.max(0, h / max));
  return (
    <figure className="twin card" aria-labelledby="m1lite-twin-cap">
      <div className="twin-stage m1lite-standin" data-testid="twin-stage" data-status="standin">
        <svg viewBox="0 0 200 120" className="m1lite-svg" role="img" aria-label="Sơ đồ đế và lift">
          <circle cx="60" cy="60" r="40" className="m1lite-base" />
          <line x1="60" y1="60" x2={ax} y2={ay} className="m1lite-arrow" />
          <circle cx={ax} cy={ay} r="3" className="m1lite-arrow-tip" />
          <rect x="150" y="10" width="20" height="100" className="m1lite-lift-track" />
          <rect
            x="150"
            y={10 + 100 * (1 - frac)}
            width="20"
            height={100 * frac}
            className="m1lite-lift-fill"
          />
        </svg>
        <p className="twin-msg" data-testid="m1lite-twin-placeholder">
          Mô hình 3D của bản gọn chưa có. Sơ đồ tạm: vận tốc đế {fmt(x)}, {fmt(y)} m/s, quay{' '}
          {fmt(theta)}°/s; lift {h === undefined ? 'chưa đọc' : `${fmt(h)} mm`}.
        </p>
      </div>
      <figcaption id="m1lite-twin-cap" className="muted">
        Sơ đồ đế nhìn từ trên (mũi tên là vận tốc) và độ cao lift, theo số runtime gửi về.
      </figcaption>
    </figure>
  );
}

/** Nửa hành trình thanh trượt (độ) quanh tư thế giữa; HAL và robot ảo vẫn kẹp theo giới hạn khớp. */
const PUSH_SPAN_DEG = 90;

/**
 * Người đẩy tay follower bản gọn ảo (twin, `twinSetJoints` theo độ): chỉ khi follower nối qua robot ảo; chỉ có tác dụng ở
 * khớp đang tắt torque (đang bật thì servo giữ, như tay thật). Không đi vòng qua lớp an toàn: không ghi `Goal_Position`.
 */
export function M1LiteTwinPush() {
  const follower = useStudio((s) => s.arms.follower);
  const desc = useStudio((s) => s.devices.follower);
  const session = useStudio((s) => s.session);
  const id = useId();
  const joints = desc
    ? [...partsOf(desc).left, ...partsOf(desc).right].filter((j) => j.locked !== true)
    : [];
  const [joint, setJoint] = useState('');
  const [deg, setDeg] = useState(0);
  if (follower?.source !== 'fake' || joints.length === 0) return null;
  const name = joints.some((j) => j.name === joint) ? joint : joints[0]!.name;
  const locked = session === 'estopping' || session === 'estopped' || session === 'fault';
  const push = (v: number) => {
    setDeg(v);
    void studio().tryCall('twinSetJoints', {
      role: 'follower',
      joints: twinJoints(follower.type, { [name]: v }),
    });
  };
  return (
    <section
      className="card twin-controls"
      aria-labelledby={`${id}-h`}
      data-testid="m1lite-twin-push"
    >
      <h3 id={`${id}-h`}>Đẩy tay robot ảo</h3>
      <p className="muted">
        Như người cầm tay follower đang thả lực: chỉ khớp tắt torque mới dịch. Góc theo độ quanh tư
        thế giữa.
      </p>
      <label className="field">
        <span>Khớp</span>
        <select
          value={name}
          onChange={(e) => {
            setJoint(e.currentTarget.value);
            setDeg(0);
          }}
        >
          {joints.map((j) => (
            <option key={j.name} value={j.name}>
              {j.name}
            </option>
          ))}
        </select>
      </label>
      <div className="twin-slider">
        <label htmlFor={`${id}-deg`}>Góc</label>
        <input
          id={`${id}-deg`}
          type="range"
          min={-PUSH_SPAN_DEG}
          max={PUSH_SPAN_DEG}
          step={1}
          value={deg}
          disabled={locked}
          aria-valuetext={`${deg} độ`}
          onChange={(e) => push(Number(e.currentTarget.value))}
        />
        <output htmlFor={`${id}-deg`} className="mono num">
          {deg}°
        </output>
      </div>
    </section>
  );
}
