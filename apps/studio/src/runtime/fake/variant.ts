// SPDX-License-Identifier: Apache-2.0
// Chọn biến thể Faibot M1 bản gọn của runtime giả (chỉ bản build `VITE_STUDIO_RUNTIME=fake`, dùng cho e2e): khoá
// `studio-e2e-m1lite` trong sessionStorage, ví dụ `{"layout":"paired","base":true}`, thêm `"liftLocked":true` để lift khoá. Vắng hoặc sai: servo đơn, đế khoá
// (như plugin lúc đầu). Bản thường không mang file này.
import { DEFAULT_M1_LITE_VARIANT, type M1LiteVariant } from '../fake-m1lite.ts';

export const M1_LITE_VARIANT_KEY = 'studio-e2e-m1lite';

export interface M1LiteVariantMessage {
  readonly type: 'm1lite-variant';
  readonly variant: M1LiteVariant;
}

export function isM1LiteVariantMessage(d: unknown): d is M1LiteVariantMessage {
  return typeof d === 'object' && d !== null && (d as { type?: unknown }).type === 'm1lite-variant';
}

/** Đọc biến thể từ chuỗi JSON; sai dạng thì mặc định. */
export function parseVariant(text: string | null): M1LiteVariant {
  if (!text) return DEFAULT_M1_LITE_VARIANT;
  try {
    const v = JSON.parse(text) as { layout?: unknown; base?: unknown; liftLocked?: unknown };
    return {
      layout: v.layout === 'paired' ? 'paired' : 'single',
      base: v.base === true,
      ...(v.liftLocked === true ? { liftLocked: true } : {}),
    };
  } catch {
    return DEFAULT_M1_LITE_VARIANT;
  }
}
