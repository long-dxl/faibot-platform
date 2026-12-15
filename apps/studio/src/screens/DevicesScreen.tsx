// SPDX-License-Identifier: Apache-2.0
// Màn Thiết bị: kết nối tay leader và follower (robot ảo hoặc cổng USB), xem trạng thái từng tay. Follower chọn
// được loại robot (SO-101 hoặc Faibot M1, lưu lựa chọn trên máy); bảng servo dựng từ mô tả tay của runtime.
// Phần camera thêm ở WP-204.
import type { ArmRole } from '@faibotic/contracts';
import { useState, type ReactNode, type Ref } from 'react';
import { Link } from '../app/router.tsx';
import type { Screen } from '../app/routes.ts';
import { CalibrationPrompt } from '../components/CalibrationPrompt.tsx';
import { PageHead } from '../components/PageHead.tsx';
import { ServoTable, servoSummary } from '../components/ServoTable.tsx';
import { ROLE_ID, ROLE_LABEL } from '../i18n/ui.vi.ts';
import {
  M1_LITE_STATIONS,
  M1_LITE_STATION_HINT,
  M1_LITE_STATION_LABEL,
  M1_LITE_TYPE,
  isM1Lite,
  type M1LiteStation,
} from '../runtime/m1lite.ts';
import { SecondLeaderCard } from '../components/SecondLeaderCard.tsx';
import {
  connectType,
  followerTypes,
  portsNeeded,
  hasServoTable,
  isDeviceFormat,
  loadFollowerType,
  loadLiteStation,
  robotLabel,
  saveFollowerType,
  saveLiteStation,
  type FollowerType,
} from '../runtime/robots.ts';
import { hasWebSerial, pickSerialPort } from '../runtime/serial.ts';
import type { ArmSource } from '../runtime/studio.ts';
import { studio, useStudio } from '../runtime/use-studio.ts';
import { PLATFORM_TRIAL } from '../trial/flag.ts';
import { TrialVirtualOnly } from '../trial/TrialNotice.tsx';

const ROLES: readonly ArmRole[] = ['leader', 'follower'];

/** Loại follower chọn được trong bản build này (bản dùng thử: không có Faibot M1 bản đầy đủ). */
const ROBOT_TYPES = followerTypes(PLATFORM_TRIAL);

/** Mô tả ngắn của từng loại follower ở ô chọn robot. */
const ROBOT_HINT: Readonly<Record<FollowerType, string>> = {
  so101_follower: '1 tay, 6 khớp',
  faibot_m1: '2 tay trên cột nâng, 15 khớp, 18 servo, 3 bus',
  [M1_LITE_TYPE]:
    '2 tay 5+1 và 3 camera; đặt trên bàn (12 chiều) hoặc lắp lên đế di động và lift (16 chiều)',
};

/** Câu thêm dưới ô chọn robot. */
const ROBOT_EXTRA: Readonly<Partial<Record<FollowerType, string>>> = {
  faibot_m1: ' Leader vẫn là một tay SO-101.',
  [M1_LITE_TYPE]:
    ' Bộ cơ bản không có leader: tay (và đế, lift khi lắp lên đế) lái bằng bàn phím hoặc gamepad. Leader SO-101 (một hoặc hai) là gói tuỳ chọn.',
};

function RobotPicker({
  value,
  onChange,
  disabled,
}: {
  readonly value: FollowerType;
  readonly onChange: (t: FollowerType) => void;
  readonly disabled: boolean;
}) {
  return (
    <div className="robot-picker">
      <fieldset
        className="segmented"
        disabled={disabled}
        aria-describedby="arm-follower-robot-hint"
      >
        <legend>Robot</legend>
        {ROBOT_TYPES.map((t) => (
          <label key={t}>
            <input
              type="radio"
              name="arm-follower-robot"
              value={t}
              checked={value === t}
              onChange={() => onChange(t)}
            />
            <span>{robotLabel(t)}</span>
          </label>
        ))}
      </fieldset>
      <p className="muted" id="arm-follower-robot-hint">
        {robotLabel(value)}: {ROBOT_HINT[value]}.{ROBOT_EXTRA[value] ?? ''}
      </p>
    </div>
  );
}

/** Chọn cấu hình robot của bản gọn (docs mục 1.3); plugin dò bus và báo nếu chọn lệch, không tự đổi. */
function StationPicker({
  value,
  onChange,
  disabled,
}: {
  readonly value: M1LiteStation;
  readonly onChange: (t: M1LiteStation) => void;
  readonly disabled: boolean;
}) {
  return (
    <div className="robot-picker" data-testid="m1lite-station">
      <fieldset
        className="segmented"
        disabled={disabled}
        aria-describedby="arm-follower-station-hint"
      >
        <legend>Cấu hình</legend>
        {M1_LITE_STATIONS.map((t) => (
          <label key={t}>
            <input
              type="radio"
              name="arm-follower-station"
              value={t}
              checked={value === t}
              onChange={() => onChange(t)}
            />
            <span>{M1_LITE_STATION_LABEL[t]}</span>
          </label>
        ))}
      </fieldset>
      <p className="muted" id="arm-follower-station-hint">
        {M1_LITE_STATION_HINT[value]}.
      </p>
    </div>
  );
}

function ArmCard({ role }: { readonly role: ArmRole }) {
  const arm = useStudio((s) => s.arms[role]);
  const desc = useStudio((s) => s.devices[role]);
  const prompt = useStudio((s) => s.calPrompt[role]);
  const worker = useStudio((s) => s.worker);
  const [source, setSource] = useState<ArmSource>('fake');
  const [robot, setRobot] = useState<FollowerType>(() => loadFollowerType(undefined, ROBOT_TYPES));
  const [station, setStation] = useState<M1LiteStation>(loadLiteStation);
  const [busy, setBusy] = useState(false);
  const id = `arm-${role}`;
  const type = arm?.type ?? connectType(role, robot, station);
  const device = isDeviceFormat(desc);
  const table = hasServoTable(desc);

  const connect = async () => {
    setBusy(true);
    try {
      const s = studio();
      if (source === 'webserial') {
        if (!hasWebSerial()) {
          s.showError({ code: 'bus.serial_unsupported', message: 'navigator.serial' });
          return;
        }
        // Bản gọn: chọn lần lượt cổng của bus tay trái rồi tay phải.
        const ports: number[] = [];
        for (let i = 0; i < portsNeeded(type); i++) {
          const index = await pickSerialPort();
          if (index === null) return;
          ports.push(index);
        }
        await s.connect(role, 'webserial', ports, type);
      } else {
        await s.connect(role, 'fake', undefined, type);
      }
    } finally {
      setBusy(false);
    }
  };

  let status: ReactNode;
  if (!arm)
    status = (
      <>
        <span className="dot dot-off" aria-hidden="true" /> Chưa kết nối
      </>
    );
  else if (!arm.calibrated)
    status = (
      <>
        <span className="dot dot-warn" aria-hidden="true" /> Đã kết nối, chưa có calibration đang
        dùng
      </>
    );
  else
    status = (
      <>
        <span className="dot dot-ok" aria-hidden="true" /> Sẵn sàng
      </>
    );

  return (
    <article className="card device" aria-labelledby={`${id}-title`} data-testid={id}>
      <header className="device-head">
        <h3 id={`${id}-title`}>{ROLE_LABEL[role]}</h3>
        <p className="device-status" data-testid={`${id}-status`}>
          {status}
        </p>
      </header>
      <dl className="facts">
        <div>
          <dt>Tên</dt>
          <dd className="mono">{ROLE_ID[role]}</dd>
        </div>
        <div>
          <dt>Loại</dt>
          <dd>
            {robotLabel(type)} <span className="mono muted">({type})</span>
          </dd>
        </div>
        <div>
          <dt>Motor</dt>
          <dd data-testid={`${id}-servos`}>
            {desc && table
              ? servoSummary(desc)
              : type === 'faibot_m1'
                ? '18 servo STS3215, STS3095'
                : isM1Lite(type)
                  ? 'Theo file cấu hình servo của robot'
                  : '6 × STS3215'}
          </dd>
        </div>
        {arm ? (
          <div>
            <dt>Nguồn</dt>
            <dd>{arm.source === 'fake' ? 'Robot ảo' : 'Cổng USB'}</dd>
          </div>
        ) : null}
      </dl>
      {arm && prompt ? <CalibrationPrompt role={role} prompt={prompt} /> : null}
      {arm && desc && table ? (
        <details className="servo-details" open>
          <summary>Bảng {servoSummary(desc).split(':')[0]}</summary>
          <ServoTable desc={desc} caption={`Servo của ${robotLabel(type)}`} />
        </details>
      ) : null}
      {arm ? (
        <div className="row-actions">
          {!arm.calibrated ? (
            <Link className="btn btn-primary" to="/calibrate">
              Calibrate
            </Link>
          ) : null}
          {!arm.calibrated && arm.source === 'fake' ? (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => {
                const s = studio();
                s.call('simPresetCalibration', role)
                  .then(async () => {
                    await s.refreshArm(role);
                    if (device) {
                      const doc = await s.call('getDeviceCalibration', role);
                      if (doc) s.saveDeviceCalibration(role, doc);
                    } else s.saveCalibration(role, await s.call('readCalibration', role));
                  })
                  .catch(() => undefined);
              }}
            >
              Dùng calibration mẫu
            </button>
          ) : null}
          <Link className="btn btn-secondary" to="/kiem-tra">
            Kiểm tra servo
          </Link>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => void studio().disconnect(role)}
          >
            Ngắt kết nối
          </button>
        </div>
      ) : (
        <div className="connect-form">
          {role === 'follower' ? (
            <RobotPicker
              value={robot}
              disabled={busy}
              onChange={(t) => {
                setRobot(t);
                saveFollowerType(t);
              }}
            />
          ) : null}
          {role === 'follower' && robot === M1_LITE_TYPE ? (
            <StationPicker
              value={station}
              disabled={busy}
              onChange={(t) => {
                setStation(t);
                saveLiteStation(t);
              }}
            />
          ) : null}
          <fieldset className="segmented" disabled={busy}>
            <legend>Nguồn</legend>
            <label>
              <input
                type="radio"
                name={`${id}-source`}
                value="fake"
                checked={source === 'fake'}
                onChange={() => setSource('fake')}
              />
              <span>Robot ảo</span>
            </label>
            {/* Bản dùng thử chỉ có robot ảo (Permissions-Policy serial=() cũng chặn WebSerial). */}
            {PLATFORM_TRIAL ? null : (
              <label>
                <input
                  type="radio"
                  name={`${id}-source`}
                  value="webserial"
                  checked={source === 'webserial'}
                  onChange={() => setSource('webserial')}
                />
                <span>Cổng USB</span>
              </label>
            )}
          </fieldset>
          {PLATFORM_TRIAL ? <TrialVirtualOnly /> : null}
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || worker !== 'ready'}
            onClick={() => void connect()}
          >
            {busy
              ? 'Đang kết nối…'
              : `Kết nối ${ROLE_LABEL[role].toLowerCase()}${role === 'follower' ? ` ${robotLabel(type)}` : ''}`}
          </button>
        </div>
      )}
    </article>
  );
}

export function DevicesScreen({
  screen,
  headingRef,
  camera,
}: {
  readonly screen: Screen;
  readonly headingRef?: Ref<HTMLHeadingElement> | undefined;
  readonly camera?: ReactNode;
}) {
  const arms = useStudio((s) => s.arms);
  const second = useStudio((s) => s.secondLeader);
  const n = Object.keys(arms).length;
  // Bản gọn: thêm ô leader thứ hai (gói hai leader); đang nối thì luôn hiện để ngắt được.
  const lite = isM1Lite(arms.follower?.type) || second !== null;
  return (
    <>
      <PageHead screen={screen} headingRef={headingRef} />
      <section aria-labelledby="arms-title" className="section">
        <div className="section-head">
          <h2 id="arms-title">Tay máy</h2>
          <p className="muted">
            {n === 0
              ? 'Chưa có tay nào. Chưa có kit thì chọn Robot ảo để làm quen các bước.'
              : `${n}/2 tay đã kết nối.`}
          </p>
        </div>
        <div className="device-grid">
          {ROLES.map((r) => (
            <ArmCard key={r} role={r} />
          ))}
          {lite ? <SecondLeaderCard /> : null}
        </div>
      </section>
      {camera}
    </>
  );
}
