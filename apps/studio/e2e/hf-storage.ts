// SPDX-License-Identifier: Apache-2.0
// Kho LFS của Hub giả (`https://storage.fake.hf.co`) cho e2e tải lên: Hub giả trả địa chỉ PUT ở host này, trang
// gửi file thẳng tới đó như với kho LFS của Hugging Face thật. Chặn host này và trả lời bằng FakeHub trong tiến
// trình test; thân PUT giữ nguyên byte. Không request nào ra mạng thật.
import type { Page } from '@playwright/test';
import type { FakeHf } from './fake-hf.ts';

export const FAKE_STORAGE = 'https://storage.fake.hf.co';

/** Gắn kho LFS giả; trả danh sách URL trang đã PUT tới. */
export async function installFakeStorage(page: Page, hf: FakeHf): Promise<string[]> {
  const puts: string[] = [];
  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type, accept',
    'access-control-allow-methods': 'PUT, OPTIONS',
  };
  await page.route(`${FAKE_STORAGE}/**`, async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: cors });
      return;
    }
    puts.push(req.url());
    const body = req.postDataBuffer();
    const res = await hf.hub.fetch(req.url(), {
      method: req.method(),
      headers: await req.allHeaders(),
      ...(body !== null ? { body: new Uint8Array(body) } : {}),
    });
    await route.fulfill({
      status: res.status,
      headers: { ...cors, 'content-type': res.headers.get('content-type') ?? 'text/plain' },
      body: Buffer.from(await res.arrayBuffer()),
    });
  });
  return puts;
}
