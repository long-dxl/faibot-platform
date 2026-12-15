// SPDX-License-Identifier: Apache-2.0
// Cấu hình màn Train lúc build: repo kịch bản job (C15) ghim mã commit. Không có thì không tạo job được.
import type { TrainScripts } from '@faibotic/train';

const SCRIPTS = /^([A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*)@([0-9a-f]{40})$/;

/** Đọc `<repo>@<commit>`; sai dạng hoặc trống thì `null`. */
export function parseScripts(raw: string | undefined): TrainScripts | null {
  const m = SCRIPTS.exec((raw ?? '').trim());
  if (m === null) return null;
  return { type: 'model', repo: m[1] as string, revision: m[2] as string };
}

/** Repo kịch bản của bản build này. */
export const TRAIN_SCRIPTS: TrainScripts | null = parseScripts(import.meta.env.VITE_TRAIN_SCRIPTS);
