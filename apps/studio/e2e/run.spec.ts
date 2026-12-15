// SPDX-License-Identifier: Apache-2.0
// WP-505 màn Chạy, phần không phụ thuộc C5 rollout: chọn model trên Hugging Face giả, đổi nhánh sang commit,
// tải model tí hon vào Cache Storage, lần sau lấy từ cache, kiểm chữ ký với SO-101 và camera; nút Bắt đầu chạy
// khoá kèm lý do; dừng khẩn bằng bàn phím trên màn này. TUI.1 1280/1024/390 px sáng/tối; TUI.2 bàn phím.
// Rollout trên twin bằng policy giả nối sau khi C5 rollout được gộp.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import {
  connectVirtual,
  expectNoOverflow,
  expectNoSeriousA11y,
  shot,
  watchConsole,
} from './helpers.ts';
import { installFakeHf, pinModel, type FakeHf } from './fake-hf.ts';

const TINY = join(dirname(fileURLToPath(import.meta.url)), '../../../tools/export-onnx/tiny');
const SHA = 'd'.repeat(40);
const REPO = 'lab-robot/act-tiny';

async function withModel(page: Page): Promise<FakeHf> {
  const hf = await installFakeHf(page);
  pinModel(hf, REPO, SHA, {
    'model.policy.json': readFileSync(join(TINY, 'tiny-act.policy.json')),
    'model.onnx': readFileSync(join(TINY, 'tiny-act.onnx')),
  });
  return hf;
}

async function loadModel(page: Page, repo = REPO): Promise<void> {
  await page.getByLabel('Repo model trên Hugging Face').fill(repo);
  await page.getByRole('button', { name: 'Tải model' }).click();
}

test.describe('màn Chạy', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('tải model từ Hub giả, ghim commit, lần sau lấy từ cache; kiểm chữ ký; chạy bị khoá kèm lý do', async ({
    page,
  }) => {
    const errors = watchConsole(page);
    const hf = await withModel(page);
    await page.goto('/chay');
    await expect(page.getByRole('heading', { level: 2, name: 'Chọn model' })).toBeVisible();
    const start = page.getByRole('button', { name: 'Bắt đầu chạy' });
    await expect(start).toBeDisabled();
    await expect(page.getByTestId('run-blocked')).toContainText('Tải một model');

    // Tên sai dạng: báo dưới ô, không gọi mạng.
    await loadModel(page, 'khong-co-gach');
    await expect(page.getByText('Tên repo cần dạng <namespace>/<tên>')).toBeVisible();
    expect(hf.urls).toEqual([]);

    await loadModel(page);
    await expect(page.getByTestId('run-model-phase')).toHaveAttribute('data-phase', 'ready');
    await expect(page.getByTestId('run-commit')).toHaveText(SHA.slice(0, 12));
    await expect(page.getByTestId('run-cameras')).toHaveText('front 640×480, wrist 640×480');
    // Chưa có camera tên front, wrist: lỗi chặn, nói cách sửa.
    await expect(page.getByTestId('run-compat')).toContainText('Policy cần camera "front"');
    await expect(start).toBeDisabled();
    await expect(page.getByTestId('run-blocked')).toContainText(
      'Nạp policy vào vòng điều khiển trước',
    );
    const resolves = hf.urls.filter((u) => u.includes('/resolve/'));
    expect(resolves.map((u) => new URL(u).pathname)).toEqual([
      `/${REPO}/resolve/${SHA}/model.policy.json`,
      `/${REPO}/resolve/${SHA}/model.onnx`,
    ]);
    await shot(page, 'chay-model');

    // Tải lại cùng commit: lấy từ cache, không tải file nào nữa.
    await page.getByLabel('Nhánh hoặc commit').fill(SHA);
    await page.getByRole('button', { name: 'Tải model' }).click();
    await expect(page.getByTestId('run-spec')).toContainText('có sẵn trên máy');
    expect(hf.urls.filter((u) => u.includes('/resolve/'))).toHaveLength(2);

    // Repo không có: câu tiếng Việt theo mã.
    await page.getByLabel('Nhánh hoặc commit').fill('main');
    await loadModel(page, 'lab-robot/khong-co');
    await expect(page.getByTestId('run-error')).toContainText('Không tìm thấy repo hoặc file');
    expect(errors.filter((e) => !e.includes('404'))).toEqual([]);
  });

  test('dừng khẩn bằng bàn phím trên màn Chạy khi tay ảo đang nối', async ({ page }) => {
    await connectVirtual(page, 'follower');
    await page
      .getByRole('navigation', { name: 'Các màn của Platform' })
      .getByRole('link', { name: 'Chạy', exact: true })
      .click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Chạy');
    await expect(page.getByRole('button', { name: 'Dừng khẩn' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Dừng khẩn' })).toHaveAttribute(
      'aria-keyshortcuts',
      'Shift+Escape',
    );
    await page.getByLabel('Repo model trên Hugging Face').focus();
    await page.keyboard.press('Shift+Escape');
    await expect(page.getByTestId('session-status')).toContainText('Đã dừng khẩn');
  });
});

for (const width of [1280, 1024, 390] as const) {
  for (const scheme of ['light', 'dark'] as const) {
    test(`chạy TUI.1 ${width}px ${scheme === 'light' ? 'sáng' : 'tối'}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: scheme });
      await withModel(page);
      await page.goto('/chay');
      await expectNoSeriousA11y(page);
      await expectNoOverflow(page);
      await loadModel(page);
      await expect(page.getByTestId('run-model-phase')).toHaveAttribute('data-phase', 'ready');
      await expectNoSeriousA11y(page);
      await expectNoOverflow(page);
      await shot(page, `chay-${width}-${scheme}`);
    });
  }
}

test('TUI.2 chọn và tải model bằng bàn phím', async ({ page }) => {
  await withModel(page);
  await page.goto('/chay');
  await page.getByLabel('Repo model trên Hugging Face').focus();
  await page.keyboard.type(REPO);
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Nhánh hoặc commit')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Tải model' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('run-model-phase')).toHaveAttribute('data-phase', 'ready');
});
