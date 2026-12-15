// SPDX-License-Identifier: Apache-2.0
// Chế độ màu: theo hệ thống (mặc định), sáng hoặc tối. Chỉ lưu lựa chọn giao diện, không lưu gì nhạy cảm.

/** Lựa chọn chế độ màu. */
export type ThemeChoice = 'system' | 'light' | 'dark';

const KEY = 'faibotic.studio.theme';

export function readTheme(): ThemeChoice {
  try {
    const v = window.localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

export function applyTheme(choice: ThemeChoice): void {
  const root = document.documentElement;
  if (choice === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', choice);
  try {
    if (choice === 'system') window.localStorage.removeItem(KEY);
    else window.localStorage.setItem(KEY, choice);
  } catch {
    // Trình duyệt chặn lưu trữ: chế độ vẫn áp dụng trong phiên này.
  }
}
