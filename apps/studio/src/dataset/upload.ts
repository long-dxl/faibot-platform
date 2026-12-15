// SPDX-License-Identifier: Apache-2.0
// Tải dataset lên Hugging Face bằng `HubClient` thật (C10, `@faibotic/hub`) dưới phiên đang đăng nhập của tab:
// tạo repo dataset riêng tư nếu chưa có (repo đã có thì giữ nguyên chế độ, không bao giờ đổi), bỏ qua file Hub đã có đúng nội dung, chia commit nhỏ, thử lại khi mất
// mạng. Token chỉ nằm trong `HubAuth`, không đi qua đây.
import type { HubAuth, UploadProgress } from '@faibotic/contracts';
import { HUB_URL, createHubClient, type HubClientOptions } from '@faibotic/hub';
import type { RepoVisibility } from '../runtime/record-log.ts';
import type { DatasetUploader } from '../runtime/studio.ts';

/**
 * Chế độ của repo dataset theo `GET /api/datasets/<repo>` (trường `private`), gọi qua `HubAuth.fetch` (gắn token
 * vì repo riêng tư cần quyền đọc). Lỗi hay trả lời lạ thì `null`: giao diện nói chưa đọc được, không đoán.
 */
export async function readVisibility(
  auth: HubAuth,
  repoId: string,
  hubUrl: string = HUB_URL,
): Promise<RepoVisibility | null> {
  try {
    const res = await auth.fetch(`${hubUrl}/api/datasets/${repoId}`);
    if (!res.ok) return null;
    const body = (await res.json()) as { private?: unknown };
    return typeof body.private === 'boolean' ? (body.private ? 'private' : 'public') : null;
  } catch {
    return null;
  }
}

/** Phần trăm tiến độ (0–100) từ tiến độ upload; xong là 100, chưa biết tổng byte là 0. */
export function uploadPct(p: UploadProgress): number {
  if (p.phase === 'done') return 100;
  if (p.bytesTotal <= 0) return 0;
  return Math.min(99, Math.floor((p.bytesDone / p.bytesTotal) * 100));
}

/**
 * `DatasetUploader` gửi lên repo dataset trùng tên với dataset trên máy (`<namespace>/<tên>`). `options` chỉ để
 * test trỏ sang Hub giả; Platform dùng mặc định (huggingface.co, `fetch` của trình duyệt).
 */
export function hubUploader(
  auth: HubAuth,
  options: Omit<HubClientOptions, 'auth'> = {},
): DatasetUploader {
  const client = createHubClient({ ...options, auth });
  return async (repoId, files, onPct) => {
    await client.upload({
      repo: { type: 'dataset', name: repoId },
      files,
      commitMessage: `Tải dataset ${repoId} từ Platform`,
      createPrivate: true,
      onProgress: (p) => onPct(uploadPct(p)),
    });
    onPct(100);
    return { visibility: await readVisibility(auth, repoId, options.hubUrl) };
  };
}
