// SPDX-License-Identifier: Apache-2.0
// Gửi một commit lên Hub. Cài đặt mặc định dùng `commitIter` của `@huggingface/hub` (MIT), tải lười để
// thư viện không vào bundle ban đầu. Thư viện tự xử lý file thường, LFS, multipart và xet; file LFS/xet
// mà Hub đã có thì không gửi lại (Hub trả lô LFS không có `actions.upload`).
import type { FetchFn } from './auth.ts';
import type { HubRepo, HubToken, UploadFile } from './contracts.ts';
import { HubError, toHubError } from './errors.ts';

/** Tham số một commit. */
export interface CommitArgs {
  readonly repo: HubRepo;
  readonly files: readonly UploadFile[];
  readonly title: string;
  /** Token bọc kín; chỉ mở ngay lúc đưa cho thư viện. */
  readonly accessToken: HubToken;
  readonly signal?: AbortSignal;
  /** Số byte đã gửi của commit này (cộng dồn). */
  readonly onBytes?: (bytes: number) => void;
}

/** Cách gửi một commit; trả mã commit. Lỗi ném `HubError` (mất mạng: `retryable`). */
export interface Committer {
  commit(args: CommitArgs): Promise<string>;
}

/** Committer dùng `@huggingface/hub`. */
export function libraryCommitter(options: { hubUrl: string; fetch: FetchFn }): Committer {
  return {
    async commit(args: CommitArgs): Promise<string> {
      const what = `commit ${args.repo.name}`;
      try {
        const { commitIter } = await import('@huggingface/hub');
        const sizes = new Map(args.files.map((f) => [f.path, f.content.size]));
        const progress = new Map<string, number>();
        const it = commitIter({
          repo: { type: args.repo.type, name: args.repo.name },
          title: args.title,
          operations: args.files.map((f) => ({
            operation: 'addOrUpdate' as const,
            path: f.path,
            content: f.content,
          })),
          accessToken: args.accessToken.reveal(),
          hubUrl: options.hubUrl,
          fetch: options.fetch as typeof fetch,
          ...(args.signal === undefined ? {} : { abortSignal: args.signal }),
        });
        for (;;) {
          const r = await it.next();
          if (r.done === true) {
            const oid = r.value?.commit.oid;
            if (oid === undefined) throw new HubError('hub.network', `${what}: không có mã commit`);
            args.onBytes?.([...sizes.values()].reduce((s, n) => s + n, 0));
            return oid;
          }
          const ev = r.value;
          if (ev.event === 'fileProgress' && ev.state === 'uploading') {
            progress.set(ev.path, ev.progress);
            let bytes = 0;
            for (const [p, frac] of progress) bytes += Math.round((sizes.get(p) ?? 0) * frac);
            args.onBytes?.(bytes);
          }
        }
      } catch (e) {
        throw toHubError(e, what, args.signal);
      }
    },
  };
}
