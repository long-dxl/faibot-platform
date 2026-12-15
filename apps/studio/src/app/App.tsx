// SPDX-License-Identifier: Apache-2.0
// Khung Platform (tên hiển thị của Platform): thanh bên 8 màn, thanh trên (thiết bị, trạng thái phiên, chế độ màu, Dừng khẩn), vùng nội dung.
import { useEffect, useRef, type ReactNode, type Ref } from 'react';
import { CameraSection } from '../camera/CameraSection.tsx';
import { EmptyScreen } from '../components/EmptyScreen.tsx';
import { EStopButton } from '../components/EStopButton.tsx';
import { SafetyAlerts } from '../components/SafetyAlerts.tsx';
import {
  E2eCrashProbe,
  SafetyAlertsCrashed,
  ScreenBoundary,
  ScreenCrashed,
} from '../components/ScreenBoundary.tsx';
import { DeviceChip, SessionStatus } from '../components/SessionStatus.tsx';
import { ThemeSelect } from '../components/ThemeSelect.tsx';
import { useStudio } from '../runtime/use-studio.ts';
import { CalibrateScreen } from '../screens/CalibrateScreen.tsx';
import { CheckScreen } from '../screens/CheckScreen.tsx';
import { DatasetScreen } from '../screens/DatasetScreen.tsx';
import { DevicesScreen } from '../screens/DevicesScreen.tsx';
import { RecordScreen } from '../screens/RecordScreen.tsx';
import { RunScreen } from '../screens/RunScreen.tsx';
import { TeleopScreen } from '../screens/TeleopScreen.tsx';
import { TrainScreen } from '../screens/TrainScreen.tsx';
import { PLATFORM_TRIAL } from '../trial/flag.ts';
import { TrialNotice } from '../trial/TrialNotice.tsx';
import faiboticIcon from '../assets/faibotic-icon.svg?url';
import { Link, navigate, usePathname } from './router.tsx';
import { HOME_PATH, SCREENS, findScreen, type Screen } from './routes.ts';

type ScreenProps = { screen: Screen; headingRef: Ref<HTMLHeadingElement> };

/** Màn đã có nội dung; màn khác hiện trạng thái rỗng. */
const VIEWS: Readonly<Record<string, (p: ScreenProps) => ReactNode>> = {
  '/thiet-bi': (p) => <DevicesScreen {...p} camera={<CameraSection />} />,
  '/kiem-tra': (p) => <CheckScreen {...p} />,
  '/calibrate': (p) => <CalibrateScreen {...p} />,
  '/teleop': (p) => <TeleopScreen {...p} />,
  '/ghi-du-lieu': (p) => <RecordScreen {...p} />,
  '/dataset': (p) => <DatasetScreen {...p} />,
  '/train': (p) => <TrainScreen {...p} />,
  '/chay': (p) => <RunScreen {...p} />,
};

export function App() {
  const pathname = usePathname();
  const screen = findScreen(pathname);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const firstRender = useRef(true);

  useEffect(() => {
    if (pathname === '/' || pathname === '/index.html') navigate(HOME_PATH, true);
  }, [pathname]);

  useEffect(() => {
    document.title = screen ? `${screen.title} · Platform` : 'Không tìm thấy · Platform';
    // Đổi màn thì đưa focus tới tiêu đề để trình đọc màn hình đọc tên màn mới; lần tải đầu thì không.
    if (firstRender.current) firstRender.current = false;
    else headingRef.current?.focus();
  }, [screen]);

  // Phím tắt dừng khẩn ở mọi màn (Shift+Esc) do EStopButton gắn, dùng chung đường gửi và báo lỗi với nút.

  const view = screen ? VIEWS[screen.path] : undefined;
  // Đang dừng khẩn: khoá mọi điều khiển của màn (PLAN 3.6, UI mục 1); nút Dừng khẩn ở thanh trên vẫn bấm được.
  const locked = useStudio((s) => s.session === 'estopping');

  return (
    <>
      <a className="skip-link" href="#noi-dung">
        Bỏ qua tới nội dung
      </a>
      <div className="shell">
        <header className="topbar">
          <p className="crumb">
            <span className="crumb-root">Platform</span>
            <span aria-hidden="true"> / </span>
            <span className="crumb-here">{screen?.title ?? 'Không tìm thấy'}</span>
          </p>
          <div className="topbar-tools">
            <DeviceChip />
            <SessionStatus />
            <ThemeSelect />
            <EStopButton />
          </div>
        </header>
        <aside className="side">
          <p className="brand">
            <img className="brand-icon" src={faiboticIcon} alt="" width="24" height="24" />
            <span>Platform</span>
          </p>
          <nav aria-label="Các màn của Platform">
            <ol className="nav">
              {SCREENS.map((s, i) => (
                <li key={s.path}>
                  <Link to={s.path} aria-current={s === screen ? 'page' : undefined}>
                    <span className="nav-step" aria-hidden="true">
                      {i + 1}
                    </span>
                    {s.title}
                  </Link>
                </li>
              ))}
            </ol>
          </nav>
          <p className="side-foot">
            Tương thích LeRobot <span className="mono">0.6.1</span>
          </p>
        </aside>
        <main id="noi-dung" tabIndex={-1}>
          {PLATFORM_TRIAL ? <TrialNotice /> : null}
          {/* Lỗi render ở băng báo hay ở màn chỉ thay vùng đó; thanh trên (Dừng khẩn, Shift+Esc) không bị gỡ. */}
          <ScreenBoundary fallback={(reload) => <SafetyAlertsCrashed onReload={reload} />}>
            <SafetyAlerts />
          </ScreenBoundary>
          <div className="screen-body" inert={locked} data-locked={locked || undefined}>
            {screen ? (
              <ScreenBoundary
                key={screen.path}
                fallback={(reload) => <ScreenCrashed title={screen.title} onReload={reload} />}
              >
                <E2eCrashProbe />
                {view ? (
                  <div>{view({ screen, headingRef })}</div>
                ) : (
                  <EmptyScreen screen={screen} headingRef={headingRef} />
                )}
              </ScreenBoundary>
            ) : (
              <>
                <header className="page-head">
                  <h1 ref={headingRef} tabIndex={-1}>
                    Không tìm thấy trang
                  </h1>
                  <p className="lead">Địa chỉ này không có trong Platform.</p>
                </header>
                <Link className="btn btn-primary" to={HOME_PATH}>
                  Về màn Thiết bị
                </Link>
              </>
            )}
          </div>
        </main>
      </div>
    </>
  );
}
