// SPDX-License-Identifier: Apache-2.0
// Tiện ích dùng chung cho e2e: kết nối robot ảo, axe, ghi lỗi console, chụp màn hình khi đặt E2E_SHOTS.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';

/** Ghi lỗi console và lỗi trang (gồm vi phạm CSP) để mỗi test đòi bằng 0. */
export function watchConsole(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  return errors;
}

/** TUI.1: axe 0 lỗi serious/critical trên trạng thái hiện tại của trang. */
export async function expectNoSeriousA11y(page: Page): Promise<void> {
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'])
    .analyze();
  const blocking = result.violations.filter(
    (v) => v.impact === 'serious' || v.impact === 'critical',
  );
  expect(
    blocking.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
}

export async function expectNoOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  if (overflow <= 0) return;
  // Kèm phần tử sâu nhất vượt mép phải để biết chỗ sửa.
  const culprits = await page.evaluate(() => {
    const w = document.documentElement.clientWidth;
    return [...document.querySelectorAll('body *')]
      .filter((e) => e.getBoundingClientRect().right > w + 1)
      .filter((e) => ![...e.children].some((c) => c.getBoundingClientRect().right > w + 1))
      .slice(0, 5)
      .map(
        (e) =>
          `${e.tagName.toLowerCase()}.${[...e.classList].join('.')} → ${Math.round(e.getBoundingClientRect().right)}`,
      );
  });
  expect(overflow, `tràn ngang: ${culprits.join('; ')}`).toBeLessThanOrEqual(0);
}

/** Kết nối một tay ảo ở màn Thiết bị. */
export async function connectVirtual(page: Page, role: 'leader' | 'follower'): Promise<void> {
  await page.goto('/thiet-bi');
  const card = page.getByTestId(`arm-${role}`);
  await card.getByRole('button', { name: /^Kết nối/ }).click();
  await expect(card.getByTestId(`arm-${role}-status`)).toContainText('Đã kết nối');
}

/** Đổi màn bằng thanh bên (không tải lại trang, giữ worker và tay đã kết nối). */
export async function goScreen(page: Page, title: string): Promise<void> {
  await page
    .getByRole('navigation', { name: 'Các màn của Platform' })
    .getByRole('link', { name: title, exact: true })
    .click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(title);
}

/** Chụp màn hình vào thư mục E2E_SHOTS nếu có đặt (để báo cáo). */
export async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env['E2E_SHOTS'];
  if (dir) await page.screenshot({ path: `${dir}/${name}.png`, fullPage: true });
}

/** Số lần ghi lại tối đa khi runtime bỏ episode vì trình duyệt giảm nhịp (máy chạy test tải nặng). */
const THROTTLE_RETRIES = 4;

/**
 * Ghi một episode ở màn Ghi dữ liệu tới khi có ít nhất `minFrames` khung. Runtime bỏ episode khi trình duyệt
 * giảm nhịp (không ghi dữ liệu lệch) và Platform khoá nút ghi tới khi nhịp ổn định; khi đó đóng cảnh báo rồi ghi
 * lại, tối đa `THROTTLE_RETRIES` lần. Lỗi khác làm test đỏ ngay.
 */
export async function recordEpisode(
  page: Page,
  task: string,
  minFrames = 20,
  timeout = 10_000,
): Promise<void> {
  const discarded = page.getByTestId('record-discarded');
  // Banner chung (lỗi runtime ở đầu trang) cũng báo giảm nhịp: runtime phát `runtime.throttled` có khi trước cả
  // lúc màn Ghi kịp hiện banner bỏ episode.
  const general = page.locator(
    '[data-code="runtime.throttled"]:not([data-testid="record-discarded"])',
  );
  const throttled = async (): Promise<boolean> =>
    ((await discarded.count()) > 0 &&
      (await discarded.getAttribute('data-code')) === 'runtime.throttled') ||
    (await general.count()) > 0;
  for (let attempt = 0; ; attempt++) {
    if ((await discarded.count()) > 0)
      await discarded.getByRole('button', { name: 'Đóng' }).click();
    for (const b of await general.getByRole('button', { name: 'Đóng' }).all()) await b.click();
    await page.getByLabel('Việc trong episode (task)').fill(task);
    // Nút bị khoá kèm lý do khi nhịp chưa ổn định; click tự chờ nút mở lại.
    await page.getByRole('button', { name: 'Ghi episode' }).click({ timeout });
    let outcome: 'ok' | 'throttled' | null = null;
    // Hết giờ mà chưa ghi được: báo kèm pha, số khung và mã lỗi đang hiện để biết nguyên nhân thật.
    const why = async (): Promise<string> => {
      const codes = await page
        .locator('[data-code]')
        .evaluateAll((els) => els.map((e) => e.getAttribute('data-code')));
      const phase = await page.getByTestId('record-phase').getAttribute('data-phase');
      const session = await page.getByTestId('session-status').textContent();
      return `pha=${phase} phiên=${session ?? ''} lỗi=[${codes.join(',')}]`;
    };
    await expect
      .poll(
        async () => {
          if (await throttled()) return (outcome = 'throttled');
          const phase = await page.getByTestId('record-phase').getAttribute('data-phase');
          const framesEl = page.getByTestId('record-frames');
          const frames = (await framesEl.count()) > 0 ? Number(await framesEl.textContent()) : 0;
          if (phase === 'recording' && frames >= minFrames) return (outcome = 'ok');
          return null;
        },
        { timeout },
      )
      .not.toBeNull()
      .catch(async (e: unknown) => {
        throw new Error(`không vào được pha ghi: ${await why()}`, { cause: e });
      });
    if (outcome === 'ok') return;
    expect(attempt, 'runtime bỏ episode vì giảm nhịp quá nhiều lần').toBeLessThan(THROTTLE_RETRIES);
  }
}

/**
 * Episode vẫn đang ghi? Nếu runtime đã bỏ episode vì giảm nhịp trong lúc test làm việc khác (axe, chụp màn hình
 * trên máy tải nặng) thì ghi lại một episode ngắn để bước tiếp theo (bỏ, dừng và lưu) có episode để thao tác.
 */
export async function ensureRecording(page: Page, task: string): Promise<void> {
  const phase = await page.getByTestId('record-phase').getAttribute('data-phase');
  if (phase !== 'recording') await recordEpisode(page, task, 1);
}
