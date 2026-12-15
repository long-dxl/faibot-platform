// SPDX-License-Identifier: Apache-2.0
// Tạo control.worker của runtime giả; chỉ vào bản build `VITE_STUDIO_RUNTIME=fake` (alias trong vite.config.ts
// thay `../control-spawn.ts`).
import { M1_LITE_VARIANT_KEY, parseVariant, type M1LiteVariantMessage } from './variant.ts';

export function spawnControlWorker(): Worker {
  const worker = new Worker(new URL('./control.worker.ts', import.meta.url), {
    type: 'module',
    name: 'control',
  });
  let text: string | null;
  try {
    text = sessionStorage.getItem(M1_LITE_VARIANT_KEY);
  } catch {
    text = null;
  }
  const msg: M1LiteVariantMessage = { type: 'm1lite-variant', variant: parseVariant(text) };
  worker.postMessage(msg);
  return worker;
}
