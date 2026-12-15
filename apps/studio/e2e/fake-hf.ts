// SPDX-License-Identifier: Apache-2.0
// Hugging Face giả cho e2e: chặn mọi request tới https://huggingface.co của trang và trả lời bằng FakeHub +
// FakeJobs chạy trong tiến trình test (Node). Không request nào ra mạng thật. Luồng log SSE của FakeJobs giữ mở
// tới khi job kết thúc; ở đây trả phần đã có rồi đóng, Platform tự nối lại như với Hub thật.
import type { Page, Route } from '@playwright/test';
import { FAKE_HUB_URL, FakeHub } from '@faibotic/hub/testing';
import { FakeJobs } from '@faibotic/train/testing';

/** Token giả (không phải token thật, chỉ có nghĩa với Hub giả). */
export const FAKE_ORG_TOKEN = `hf_e2e${'Z'.repeat(32)}`;

export interface FakeHf {
  readonly hub: FakeHub;
  readonly jobs: FakeJobs;
  /** Mọi URL trang đã gọi tới Hugging Face (không có header). */
  readonly urls: string[];
  /** Đặt để trả lời thay Hub giả cho request khớp (tiêm lỗi); `null` thì để Hub giả trả lời. */
  inject: ((method: string, path: string) => { status: number; body: string } | null) | null;
}

async function readSnapshot(res: Response): Promise<Uint8Array> {
  const reader = res.body?.getReader();
  if (reader === undefined) return new Uint8Array();
  const parts: Uint8Array[] = [];
  for (;;) {
    const next = await Promise.race([
      reader.read(),
      new Promise<null>((r) => setTimeout(() => r(null), 150)),
    ]);
    if (next === null || next.done) break;
    parts.push(next.value);
  }
  void reader.cancel().catch(() => undefined);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}

/** Gắn Hugging Face giả vào trang: tổ chức `org`, token `FAKE_ORG_TOKEN` đủ quyền (hoặc `grant` 402/403). */
export async function installFakeHf(
  page: Page,
  org = 'lab-robot',
  grant: 'ok' | 402 | 403 = 'ok',
): Promise<FakeHf> {
  const hub = new FakeHub();
  const jobs = new FakeJobs(FAKE_HUB_URL, hub.fetch);
  hub.addOrg(org, ['sinhvien']);
  hub.addToken(FAKE_ORG_TOKEN, {
    user: 'sinhvien',
    role: 'fineGrained',
    scoped: [{ org, permissions: ['repo.content.read', 'repo.write', 'job.write'] }],
  });
  jobs.grant(FAKE_ORG_TOKEN, org, grant);
  const urls: string[] = [];
  const hf: FakeHf = { hub, jobs, urls, inject: null };
  const handle = async (route: Route): Promise<void> => {
    const req = route.request();
    const real = new URL(req.url());
    urls.push(real.href);
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization, content-type, accept',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
    };
    if (req.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: cors });
      return;
    }
    const injected = hf.inject?.(req.method(), real.pathname) ?? null;
    if (injected !== null) {
      await route.fulfill({
        status: injected.status,
        headers: { ...cors, 'content-type': 'application/json' },
        body: injected.body,
      });
      return;
    }
    const url = `${FAKE_HUB_URL}${real.pathname}${real.search}`;
    const body = req.postData();
    const res = await jobs.fetch(url, {
      method: req.method(),
      headers: await req.allHeaders(),
      ...(body !== null ? { body } : {}),
    });
    const bytes = await readSnapshot(res);
    const headers: Record<string, string> = {
      ...cors,
      'content-type': res.headers.get('content-type') ?? 'application/json',
    };
    await route.fulfill({ status: res.status, headers, body: Buffer.from(bytes) });
  };
  await page.route('https://huggingface.co/**', handle);
  return hf;
}

/**
 * Repo model ghim một commit trên Hub giả: `revision/main` trả `sha`, và `paths-info/<sha>` (POST) trả `size` của
 * từng file như Hub thật, để bước so số byte `model.onnx` sau khi tải (PLAN 3.12 mục 3) chạy đúng đường thật.
 * Hub giả chỉ phục vụ `paths-info/main` cho luồng tải lên nên phần này tiêm ở đây.
 */
export function pinModel(
  hf: FakeHf,
  repo: string,
  sha: string,
  files: Readonly<Record<string, Uint8Array>>,
): void {
  hf.hub.seedRepo('model', repo, false, files);
  const info = JSON.stringify(
    Object.entries(files).map(([path, data]) => ({ path, type: 'file', size: data.byteLength })),
  );
  hf.inject = (method, path) => {
    if (method === 'GET' && path === `/api/models/${repo}/revision/main`)
      return { status: 200, body: JSON.stringify({ sha }) };
    if (method === 'POST' && path === `/api/models/${repo}/paths-info/${sha}`)
      return { status: 200, body: info };
    return null;
  };
}
