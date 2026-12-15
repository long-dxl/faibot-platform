// SPDX-License-Identifier: Apache-2.0
// Router tối thiểu trên History API: đủ cho 8 màn phẳng, không thêm dependency.
// Đường dẫn trong app không kèm gốc của bản build (`import.meta.env.BASE_URL`, bản dùng thử: `/platform/app/`);
// router thêm gốc khi ghi vào thanh địa chỉ và bỏ gốc khi đọc.
import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from 'react';

/** Gốc của bản build, không có `/` cuối (`''` khi base là `/`). */
const BASE = import.meta.env.BASE_URL.replace(/\/+$/, '');

/** Đường dẫn trong app → đường dẫn trên thanh địa chỉ. */
export function toHref(path: string): string {
  return `${BASE}${path}`;
}

/** Đường dẫn trên thanh địa chỉ → đường dẫn trong app (ngoài gốc thì giữ nguyên). */
export function fromLocation(pathname: string): string {
  if (BASE === '') return pathname;
  if (pathname === BASE) return '/';
  return pathname.startsWith(`${BASE}/`) ? pathname.slice(BASE.length) : pathname;
}

const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener('popstate', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('popstate', listener);
  };
}

function notify(): void {
  for (const l of listeners) l();
}

/** Đổi trang trong app; `replace` không thêm mục vào lịch sử. */
export function navigate(to: string, replace = false): void {
  if (replace) history.replaceState(null, '', toHref(to));
  else history.pushState(null, '', toHref(to));
  notify();
}

/** Đường dẫn hiện tại, cập nhật khi đổi trang hoặc bấm Back. */
export function usePathname(): string {
  return useSyncExternalStore(
    subscribe,
    () => fromLocation(location.pathname),
    () => '/',
  );
}

type LinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> & { to: string };

/** Liên kết trong app: bấm thường thì đổi trang không tải lại; Ctrl/Cmd/giữa chuột vẫn mở tab mới. */
export function Link({ to, onClick, ...rest }: LinkProps) {
  const handle = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
      return;
    e.preventDefault();
    if (fromLocation(location.pathname) !== to) navigate(to);
  };
  return <a href={toHref(to)} onClick={handle} {...rest} />;
}
