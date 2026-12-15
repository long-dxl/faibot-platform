// SPDX-License-Identifier: Apache-2.0
// Khung Studio (WP-010): 8 màn ở 1280, 1024 và 390 px, sáng và tối.
// TUI.1 axe 0 lỗi serious/critical; TUI.2 đi hết bằng bàn phím; phông tự host; RPC tới control.worker.
// An toàn (WP-U01): nút Dừng khẩn và Shift+Esc, cả hai trên từng màn trong 8 màn, ở 1280 và 1024 px, khi tay
// đang nối: phiên vào dừng khẩn, torque tắt, câu báo đọc đúng một lần.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { connectVirtual, goScreen } from './helpers.ts';
import { SCREENS } from './routes.ts';

const WIDTHS = [1280, 1024, 390] as const;
const SCHEMES = ['light', 'dark'] as const;

/** Ghi lỗi console và lỗi trang (gồm vi phạm CSP) để mỗi test đòi bằng 0. */
function watchConsole(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  return errors;
}

for (const width of WIDTHS) {
  for (const scheme of SCHEMES) {
    test.describe(`${width}px, ${scheme === 'light' ? 'sáng' : 'tối'}`, () => {
      test.use({ viewport: { width, height: 800 }, colorScheme: scheme });

      for (const screen of SCREENS) {
        test(`${screen.path}: trạng thái rỗng, axe 0 serious/critical, không tràn ngang`, async ({
          page,
        }) => {
          const errors = watchConsole(page);
          await page.goto(screen.path);
          await expect(page.getByRole('heading', { level: 1 })).toHaveText(screen.title);
          // Màn Thiết bị luôn có ô kết nối; màn Train mở bằng ô đăng nhập Hugging Face, màn Chạy bằng ô chọn model
          // (không cần tay máy);
          // các màn khác ở trạng thái rỗng khi chưa có tay máy.
          const FIRST_H2: Readonly<Record<string, string>> = {
            '/thiet-bi': 'Tay máy',
            '/train': 'Đăng nhập Hugging Face',
            '/chay': 'Chọn model',
          };
          const h2 = FIRST_H2[screen.path] ?? screen.empty.title;
          await expect(page.getByRole('heading', { level: 2, name: h2 })).toBeVisible();
          await expect(page.getByRole('button', { name: 'Dừng khẩn' })).toBeVisible();
          // Màn rộng có breadcrumb; màn hẹp ẩn đi vì tên màn đã ở tiêu đề.
          if (width >= 900) await expect(page.locator('.crumb-here')).toHaveText(screen.title);
          else await expect(page.locator('.crumb')).toBeHidden();
          await expect(page.getByTestId('session-status')).toContainText('Rảnh');
          await expect(page).toHaveTitle(`${screen.title} · Platform`);
          // Token màu đã nạp đúng chế độ: nền trang là --bg của ui-tokens.
          const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
          expect(bg).toBe(scheme === 'light' ? 'rgb(245, 245, 247)' : 'rgb(11, 13, 24)');

          const result = await new AxeBuilder({ page })
            .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'])
            .analyze();
          const blocking = result.violations.filter(
            (v) => v.impact === 'serious' || v.impact === 'critical',
          );
          expect(
            blocking.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
          ).toEqual([]);

          const overflow = await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          );
          expect(overflow, 'tràn ngang').toBeLessThanOrEqual(0);
          expect(errors).toEqual([]);
        });
      }
    });
  }
}

test.describe('bàn phím (TUI.2)', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('Tab: link bỏ qua, Dừng khẩn, rồi tới từng màn bằng Enter', async ({ page }) => {
    await page.goto('/thiet-bi');
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'Bỏ qua tới nội dung' })).toBeFocused();

    const nav = page.getByRole('navigation', { name: 'Các màn của Platform' });
    for (const screen of SCREENS) {
      const link = nav.getByRole('link', { name: screen.title });
      // Tab tới đúng liên kết của màn, có giới hạn số lần bấm để không lặp vô hạn.
      let found = false;
      for (let i = 0; i < 40 && !found; i++) {
        await page.keyboard.press('Tab');
        found = await link.evaluate((el) => el === document.activeElement);
      }
      expect(found, `Tab tới được ${screen.title}`).toBe(true);
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(new RegExp(`${screen.path}$`));
      await expect(link).toHaveAttribute('aria-current', 'page');
      // Đổi màn đưa focus tới tiêu đề; Tab tiếp theo đi tiếp trong nội dung.
      if (screen !== SCREENS[0]) {
        await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
      }
      await page.goto(screen.path);
    }
  });

  test('Dừng khẩn bấm được bằng bàn phím và báo trạng thái', async ({ page }) => {
    await page.goto('/teleop');
    const estop = page.getByRole('button', { name: 'Dừng khẩn' });
    let found = false;
    for (let i = 0; i < 10 && !found; i++) {
      await page.keyboard.press('Tab');
      found = await estop.evaluate((el) => el === document.activeElement);
    }
    expect(found).toBe(true);
    await page.keyboard.press('Enter');
    await expect(page.getByRole('alert').filter({ hasText: 'Đã dừng khẩn' })).toContainText(
      'Torque mọi tay đã tắt',
    );
    await expect(page.getByTestId('session-status')).toContainText('Đã dừng khẩn');
    // Thoát dừng khẩn bằng bàn phím: nút Đặt lại trong dải báo.
    await page.getByRole('button', { name: 'Đặt lại' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('session-status')).toContainText('Rảnh');
  });

  test('link bỏ qua đưa focus vào nội dung chính', async ({ page }) => {
    await page.goto('/dataset');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(page.locator('main')).toBeFocused();
  });
});

/** Câu xác nhận torque đã tắt sau dừng khẩn. */
const ESTOP_DONE = /torque mọi tay đã tắt/i;

/**
 * Đếm số lần câu ESTOP_DONE được đưa vào một vùng đọc tự động (role status/alert, aria-live): mỗi vùng chuyển từ
 * không có sang có câu này (kể cả vùng mới gắn vào trang) tính một lần đọc. Trả hàm đọc số đếm rồi đặt về 0.
 */
async function watchAnnounce(page: Page): Promise<() => Promise<number>> {
  await page.evaluate((src) => {
    const re = new RegExp(src, 'i');
    const w = window as unknown as { __said: number };
    w.__said = 0;
    let had = new Set<Element>();
    const scan = () => {
      const now = new Set<Element>();
      for (const el of document.querySelectorAll('[role="status"], [role="alert"], [aria-live]')) {
        if (el.getAttribute('aria-live') === 'off') continue;
        if (re.test(el.textContent ?? '')) {
          now.add(el);
          if (!had.has(el)) w.__said++;
        }
      }
      had = now;
    };
    scan();
    new MutationObserver(scan).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['role', 'aria-live'],
    });
  }, ESTOP_DONE.source);
  return () =>
    page.evaluate(() => {
      const w = window as unknown as { __said: number };
      const n = w.__said;
      w.__said = 0;
      return n;
    });
}

async function setTorque(page: Page, on: boolean): Promise<void> {
  await goScreen(page, 'Kiểm tra');
  await page.getByRole('radio', { name: 'Tay follower' }).check();
  const btn = page.getByRole('button', { name: /^Torque:/ });
  if ((await btn.textContent()) !== `Torque: ${on ? 'Bật' : 'Tắt'}`) await btn.click();
  await expect(btn).toHaveText(`Torque: ${on ? 'Bật' : 'Tắt'}`);
}

const ESTOP_WAYS = [
  { name: 'Shift+Esc', press: (page: Page) => page.keyboard.press('Shift+Escape') },
  {
    name: 'nút Dừng khẩn',
    press: (page: Page) => page.getByRole('button', { name: 'Dừng khẩn' }).click(),
  },
] as const;

// Cả hai cách dừng ở mọi màn, ở cả hai độ rộng màn máy tính. Trước mỗi lần dừng bật torque follower; sau đó
// đọc lại ở màn Kiểm tra là đã tắt, phiên ở "Đã dừng khẩn", câu xác nhận được đọc đúng một lần.
for (const width of [1280, 1024] as const) {
  test.describe(`dừng khẩn trên 8 màn, ${width}px`, () => {
    test.use({ viewport: { width, height: 800 } });

    for (const way of ESTOP_WAYS) {
      test(`tay ảo đang nối: ${way.name} ở mọi màn tắt torque, báo một lần, Đặt lại về Rảnh`, async ({
        page,
      }) => {
        // 8 màn, mỗi màn bật torque, dừng, đọc lại, Đặt lại: máy có tải mất gần 30 s, nên nới riêng test này.
        test.setTimeout(90_000);
        const errors = watchConsole(page);
        await connectVirtual(page, 'follower');
        const said = await watchAnnounce(page);
        const status = page.getByTestId('session-status');
        const estop = page.getByRole('button', { name: 'Dừng khẩn' });
        for (const screen of SCREENS) {
          await setTorque(page, true);
          await goScreen(page, screen.title);
          await expect(estop).toBeVisible();
          await expect(estop).toBeInViewport();
          await said();
          await way.press(page);
          await expect(status, screen.title).toContainText('Đã dừng khẩn');
          const banner = page.getByRole('alert').filter({ hasText: 'Đã dừng khẩn' });
          await expect(banner, screen.title).toHaveAttribute('data-code', 'runtime.estop');
          await expect(banner).toContainText(ESTOP_DONE);
          // Chờ lâu hơn một nhịp trạng thái để bắt câu báo bị lặp.
          await page.waitForTimeout(300);
          expect(await said(), `${screen.title}: số lần đọc câu báo`).toBe(1);
          await goScreen(page, 'Kiểm tra');
          await page.getByRole('radio', { name: 'Tay follower' }).check();
          await expect(page.getByRole('button', { name: /^Torque:/ }), screen.title).toHaveText(
            'Torque: Tắt',
          );
          await banner.getByRole('button', { name: 'Đặt lại' }).click();
          await expect(status, screen.title).toContainText('Rảnh');
        }
        expect(errors).toEqual([]);
      });
    }
  });
}

test.describe('khung', () => {
  test('/ chuyển về màn Thiết bị; địa chỉ lạ có trang tiếng Việt', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveURL(/\/thiet-bi$/);
    await page.goto('/khong-co');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Không tìm thấy trang');
    await page.getByRole('link', { name: 'Về màn Thiết bị' }).click();
    await expect(page).toHaveURL(/\/thiet-bi$/);
  });

  test('nút Back của trình duyệt trả về màn trước', async ({ page }) => {
    await page.goto('/thiet-bi');
    await page.getByRole('link', { name: 'Calibrate', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Calibrate');
    await page.goBack();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Thiết bị');
  });

  test('mọi tài nguyên cùng origin; phông tự host được dùng', async ({ page, baseURL }) => {
    const foreign: string[] = [];
    page.on('request', (r) => {
      if (!r.url().startsWith(baseURL ?? '') && !r.url().startsWith('data:')) foreign.push(r.url());
    });
    await page.goto('/thiet-bi');
    const loaded = await page.evaluate(async () => {
      const text = 'Thiết bị đã sẵn sàng';
      const specs = [
        '16px Inter',
        '600 16px Inter',
        '700 16px "Be Vietnam Pro"',
        '16px "JetBrains Mono"',
      ];
      await Promise.all(specs.map((s) => document.fonts.load(s, text)));
      return specs.map((s) => document.fonts.check(s, text));
    });
    expect(loaded).toEqual([true, true, true, true]);
    expect(foreign).toEqual([]);
  });

  test('chọn chế độ Tối thì giữ sau khi tải lại', async ({ page }) => {
    await page.goto('/train');
    // Ô chọn có nhãn nhìn thấy, tên truy cập là "Giao diện".
    const select = page.getByRole('combobox', { name: 'Giao diện', exact: true });
    await expect(page.getByText('Giao diện', { exact: true })).toBeVisible();
    await expect(select).toHaveAccessibleName('Giao diện');
    await select.selectOption('dark');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(bg).toBe('rgb(11, 13, 24)');
  });
});
