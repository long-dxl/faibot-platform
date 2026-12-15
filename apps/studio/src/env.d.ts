// SPDX-License-Identifier: Apache-2.0
// Import CSS chỉ để lấy tác dụng phụ; Vite gom vào bản build.
declare module '*.css';

// Vite trả URL của tài sản khi import kèm `?url`.
declare module '*?url' {
  const url: string;
  export default url;
}

// Vite dựng worker từ một điểm vào khi import kèm `?worker` (policy.worker của `@faibotic/policy`).
declare module '*?worker' {
  const WorkerCtor: new (options?: { name?: string }) => Worker;
  export default WorkerCtor;
}

// Biến build của Vite mà Platform đọc (không nạp `vite/client` để giữ kiểu DOM thuần).
interface ImportMeta {
  readonly env: {
    /** `fake`: control.worker chạy bản giả `FakeRuntime` thay runtime thật (WP-U02a). */
    readonly VITE_STUDIO_RUNTIME?: string;
    /**
     * Repo kịch bản job train đã phát hành, dạng `<namespace>/<tên>@<mã commit 40 hex>` (C15). Không đặt thì màn
     * Train vẫn ước chi phí nhưng không tạo job. Bản e2e đặt một repo giả (API Hugging Face giả lập).
     */
    readonly VITE_TRAIN_SCRIPTS?: string;
    /** Client ID của OAuth app Hugging Face (công khai). Không đặt thì chỉ có cách dán token. */
    readonly VITE_HF_OAUTH_CLIENT_ID?: string;
    /** `1`: Platform bản dùng thử (build với `PLATFORM_APP=1`, tooling/platform-app.ts). */
    readonly VITE_PLATFORM_APP?: string;
    /** Gốc đường dẫn của bản build (`/`, bản dùng thử: `/platform/app/`). */
    readonly BASE_URL: string;
  };
}

// Vite gom các file khớp mẫu thành hàm nạp lười (`import.meta.glob`); không có file nào khớp thì trả bảng rỗng.
interface ImportMeta {
  glob<T = unknown>(pattern: string): Record<string, () => Promise<T>>;
}
