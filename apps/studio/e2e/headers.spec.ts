// SPDX-License-Identifier: Apache-2.0
// T0.4: header bảo mật trên bản preview khớp tooling/security-headers.json; trang chạy không vi phạm CSP.
import { expect, test } from '@playwright/test';
import { securityHeaders } from '../../../tooling/vite-security-headers.ts';

test('preview trả CSP và Permissions-Policy đúng file nguồn, không bật COOP/COEP', async ({
  page,
}) => {
  const violations: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') violations.push(m.text());
  });
  const res = await page.goto('/thiet-bi');
  expect(res).not.toBeNull();
  const headers = res?.headers() ?? {};

  for (const [name, value] of Object.entries(securityHeaders())) {
    expect(headers[name.toLowerCase()], name).toBe(value);
  }
  const csp = headers['content-security-policy'] ?? '';
  expect(csp).toContain("default-src 'self'");
  expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
  const pp = headers['permissions-policy'] ?? '';
  expect(pp).toContain('serial=(self)');
  expect(pp).toContain('camera=(self)');
  expect(pp).toContain('usb=()');
  expect(headers['cross-origin-embedder-policy']).toBeUndefined();
  expect(headers['cross-origin-opener-policy']).toBeUndefined();

  // Tài nguyên con (JS, worker) cũng có header.
  const js = await page.request.get(
    (await page.locator('script[type="module"]').getAttribute('src')) ?? '/',
  );
  expect(js.headers()['content-security-policy']).toBe(csp);

  await expect(page.getByTestId('session-status')).toContainText('Rảnh');
  expect(violations).toEqual([]);
});
