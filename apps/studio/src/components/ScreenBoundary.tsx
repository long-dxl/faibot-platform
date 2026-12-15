// SPDX-License-Identifier: Apache-2.0
// Chặn lỗi render của một vùng (màn, băng báo an toàn) để lỗi đó không gỡ cả cây React: thanh trên, nút Dừng khẩn
// và phím Shift+Esc nằm ngoài vùng này nên vẫn dùng được. Vùng lỗi hiện câu tiếng Việt và nút tải lại vùng đó.
import { Component, type ErrorInfo, type ReactNode } from 'react';

export interface ScreenBoundaryProps {
  /** Nội dung khi vùng lỗi; nhận hàm tải lại vùng. */
  readonly fallback: (reload: () => void) => ReactNode;
  readonly children: ReactNode;
}

interface State {
  readonly failed: boolean;
  /** Đổi mỗi lần tải lại, để React dựng lại vùng từ đầu (bỏ state cũ đã gây lỗi). */
  readonly round: number;
}

export class ScreenBoundary extends Component<ScreenBoundaryProps, State> {
  override state: State = { failed: false, round: 0 };

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    // Ghi cho gói chẩn đoán và devtools; người dùng thấy câu tiếng Việt ở `fallback`.
    console.error('Platform: một vùng màn hình lỗi khi hiển thị', error, info.componentStack);
  }

  private readonly reload = (): void => {
    this.setState((s) => ({ failed: false, round: s.round + 1 }));
  };

  override render(): ReactNode {
    if (this.state.failed) return this.props.fallback(this.reload);
    return <ScreenRound key={this.state.round}>{this.props.children}</ScreenRound>;
  }
}

function ScreenRound({ children }: { readonly children: ReactNode }) {
  return <>{children}</>;
}

/** Màn lỗi khi render: giữ tiêu đề màn, báo lỗi (role=alert), nút tải lại màn. */
export function ScreenCrashed({
  title,
  onReload,
}: {
  readonly title: string;
  readonly onReload: () => void;
}) {
  return (
    <>
      <header className="page-head">
        <div>
          <h1 tabIndex={-1}>{title}</h1>
        </div>
      </header>
      <div className="banner" role="alert" data-testid="screen-crashed">
        <svg className="banner-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path d="M12 3 2 21h20L12 3Z" />
          <path d="M12 10v5M12 18h.01" />
        </svg>
        <div className="banner-body">
          <p className="banner-title">Màn {title} gặp lỗi khi hiển thị</p>
          <p className="banner-hint">
            Nút Dừng khẩn và phím Shift+Esc vẫn dùng được. Bấm Tải lại màn để thử lại; nếu vẫn lỗi,
            chuyển sang màn khác hoặc tải lại trang.
          </p>
        </div>
        <div className="banner-actions">
          <button type="button" className="btn btn-secondary" onClick={onReload}>
            Tải lại màn
          </button>
        </div>
      </div>
    </>
  );
}

/** Băng báo an toàn lỗi khi render: vẫn phải nói điều an toàn nhất cần làm. */
export function SafetyAlertsCrashed({ onReload }: { readonly onReload: () => void }) {
  return (
    <div className="banner" role="alert" data-testid="safety-alerts-crashed">
      <div className="banner-body">
        <p className="banner-title">Không hiện được cảnh báo an toàn</p>
        <p className="banner-hint">
          Platform không vẽ được dải cảnh báo. Nếu tay máy đang chạy hoặc vừa dừng khẩn, ngắt nguồn
          servo rồi tải lại trang.
        </p>
      </div>
      <div className="banner-actions">
        <button type="button" className="btn btn-secondary" onClick={onReload}>
          Thử lại
        </button>
      </div>
    </div>
  );
}

/**
 * Chỉ có trong bản build runtime giả (`VITE_STUDIO_RUNTIME=fake`, chỉ dùng cho e2e): khoá `studio-e2e-throw` trong
 * sessionStorage bằng `1` thì màn ném lỗi khi render, để e2e kiểm vùng lỗi. Bản thường bỏ hẳn nhánh này lúc build.
 */
export const E2E_THROW_KEY = 'studio-e2e-throw';

export function E2eCrashProbe(): null {
  if (import.meta.env.VITE_STUDIO_RUNTIME === 'fake') {
    let armed: boolean;
    try {
      armed = sessionStorage.getItem(E2E_THROW_KEY) === '1';
    } catch {
      armed = false;
    }
    if (armed) throw new Error('e2e: màn ném lỗi khi render');
  }
  return null;
}
