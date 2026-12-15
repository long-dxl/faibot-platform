// SPDX-License-Identifier: Apache-2.0
// Điều khiển tay leader ảo (PLAN 3.6 điểm 3, T2.7d): thanh trượt đóng vai tay người đẩy leader, nút chạy
// clip mẫu và giữ yên. Chỉ hiện khi leader nối qua bus ảo; lệnh đi qua `twinSetJoints`, `twinPlay` của
// `SimControlApi`, không ghi `Goal_Position`: follower vẫn nhận lệnh qua teleop và lớp an toàn như tay thật.
import { useEffect, useState } from 'react';
import { twinJoints } from '../runtime/m1lite.ts';
import { MOTORS, type Motor } from '../runtime/motors.ts';
import { studio, useStudio } from '../runtime/use-studio.ts';

/** Nửa hành trình (độ) quanh giữa của từng khớp SO-101, theo dải thô thường gặp của tay ảo. */
const SPAN_DEG: Readonly<Record<Motor, number>> = {
  shoulder_pan: 115,
  shoulder_lift: 104,
  elbow_flex: 95,
  wrist_flex: 87,
  wrist_roll: 180,
  gripper: 63,
};

const LABEL: Readonly<Record<Motor, string>> = {
  shoulder_pan: 'Xoay đế',
  shoulder_lift: 'Nâng vai',
  elbow_flex: 'Gập khuỷu',
  wrist_flex: 'Gập cổ tay',
  wrist_roll: 'Xoay cổ tay',
  gripper: 'Kẹp',
};

const ZERO: Readonly<Record<Motor, number>> = Object.fromEntries(
  MOTORS.map((m) => [m, 0]),
) as Record<Motor, number>;

export function TwinControls() {
  const leader = useStudio((s) => s.arms.leader);
  const session = useStudio((s) => s.session);
  const [deg, setDeg] = useState<Readonly<Record<Motor, number>>>(ZERO);
  const [playing, setPlaying] = useState(false);
  const locked = session === 'estopping' || session === 'estopped' || session === 'fault';
  // Dừng khẩn hay lỗi dừng mọi clip ở runtime.
  useEffect(() => {
    if (locked) setPlaying(false);
  }, [locked]);
  if (leader?.source !== 'fake') return null;

  const move = (m: Motor, v: number) => {
    setDeg((d) => ({ ...d, [m]: v }));
    setPlaying(false);
    void studio().tryCall('twinSetJoints', {
      role: 'leader',
      joints: twinJoints(leader.type, { [m]: v }),
    });
  };
  const play = async (on: boolean) => {
    try {
      await studio().call('twinPlay', {
        role: 'leader',
        clip: on ? { kind: 'trajectory', seed: 1 } : { kind: 'hold' },
      });
      setPlaying(on);
    } catch {
      // Lỗi đã hiện ở banner.
    }
  };

  return (
    <section
      className="card twin-controls"
      aria-labelledby="twin-controls-title"
      data-testid="twin-controls"
    >
      <h3 id="twin-controls-title">Tay leader ảo</h3>
      <p className="muted">
        Kéo thanh trượt như đang cầm tay leader; follower bám theo qua teleop và lớp an toàn. Góc
        tính bằng độ quanh giữa hành trình.
      </p>
      <div className="twin-sliders">
        {MOTORS.map((m) => (
          <div className="twin-slider" key={m}>
            <label htmlFor={`twin-${m}`}>
              {LABEL[m]} <span className="mono muted">{m}</span>
            </label>
            <input
              id={`twin-${m}`}
              type="range"
              min={-SPAN_DEG[m]}
              max={SPAN_DEG[m]}
              step={1}
              value={deg[m]}
              disabled={locked}
              aria-valuetext={`${deg[m]} độ`}
              onChange={(e) => move(m, Number(e.currentTarget.value))}
            />
            <output htmlFor={`twin-${m}`} className="mono num">
              {deg[m]}°
            </output>
          </div>
        ))}
      </div>
      <div className="row-actions">
        <button
          type="button"
          className="btn btn-secondary"
          disabled={locked || playing}
          onClick={() => void play(true)}
        >
          Chạy quỹ đạo mẫu
        </button>
        <button
          type="button"
          className="btn btn-ghost"
          disabled={locked || !playing}
          onClick={() => void play(false)}
        >
          Giữ yên
        </button>
      </div>
      <p className="sr-only" role="status">
        {playing ? 'Leader ảo đang chạy quỹ đạo mẫu.' : ''}
      </p>
    </section>
  );
}
