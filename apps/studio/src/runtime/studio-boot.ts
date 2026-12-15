// SPDX-License-Identifier: Apache-2.0
// Khởi động kho Platform một lần và khởi động lại theo yêu cầu (tách khỏi use-studio để test không cần worker).
import type { Studio } from './studio.ts';

/**
 * Lấy kho theo kiểu lười: tạo và khởi động worker đúng một lần, ở lần gọi đầu. Các lần gọi sau (mỗi lần render)
 * chỉ trả kho, không gọi `start()`: `start()` sau khi worker `failed` đặt lại bản chụp về ban đầu và khởi động
 * lại, nên gọi trong render sẽ xoá trạng thái lỗi ngay khi nó vừa hiện (chip kẹt ở "Đang khởi động"). Khởi động
 * lại chỉ qua `restartStudio`, khi người dùng bấm Thử lại.
 */
export function lazyStudio(create: () => Studio): () => Studio {
  let instance: Studio | null = null;
  return () => {
    if (instance === null) {
      instance = create();
      instance.start();
    }
    return instance;
  };
}

/**
 * Khởi động lại worker sau lỗi (nút Thử lại). `start()` báo người nghe ngay (chip sang "Đang khởi động") và giữ
 * cảnh báo ngắt nguồn. Worker không lỗi thì không làm gì.
 */
export function restartStudio(s: Studio): void {
  if (s.getSnapshot().worker !== 'failed') return;
  s.start();
}
