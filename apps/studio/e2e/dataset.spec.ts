// SPDX-License-Identifier: Apache-2.0
// Màn Dataset trên kho OPFS thật (C9 v0.2 `DatasetStorage`, PLAN 3.13): dataset của phiên trước hiện trong bảng;
// dataset chết giữa chừng có nút Khôi phục, hộp xác nhận nêu đúng episode sẽ bị loại trước khi xoá gì; khôi phục
// giữ episode đã chốt; dọn hỏi xác nhận; tab khác đang giữ khoá thì báo bằng tiếng Việt và không xoá. Kho được
// dựng sẵn bằng OPFS của trang (không qua bộ ghi) để mô phỏng tab bị đóng giữa lúc ghi.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { expectNoOverflow, expectNoSeriousA11y, shot, watchConsole } from './helpers.ts';

const CRASH = 'lab-e2e/crash';

/**
 * Dataset v3.0 do LeRobot Python 0.6.1 ghi (3 episode, 9 khung, chung một file parquet): khôi phục đọc thật
 * `meta/episodes` và `tasks.parquet`, nên kho chết giữa chừng phải có parquet thật, không dùng file giả.
 */
const PY_DATASET = fileURLToPath(
  new URL('../../../tools/compat/fixtures/dataset_v3_python/', import.meta.url),
);

/** Mọi file của dataset mẫu Python, đường dẫn tương đối kèm nội dung base64. */
function pyDataset(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else out[relative(PY_DATASET, p).split(sep).join('/')] = readFileSync(p).toString('base64');
    }
  };
  walk(PY_DATASET);
  return out;
}

/**
 * Dựng dataset chết giữa chừng từ dataset mẫu Python: 3 episode đã chốt, file đánh dấu đang ghi episode 3 và
 * file parquet dở `file-003` của episode 3 (sẽ bị loại khi khôi phục).
 */
async function seedCrash(page: Page, repoId: string): Promise<void> {
  const files = {
    ...pyDataset(),
    '.faibotic/open.json': Buffer.from(
      JSON.stringify({ version: 1, repoId, phase: 'recording', episode: 3, at: 0 }),
    ).toString('base64'),
    // Bộ ghi của Platform ghi mỗi episode một file: episode 3 dở nằm ở file-003.
    'data/chunk-000/file-003.parquet': Buffer.from('x').toString('base64'),
  };
  await page.evaluate(
    async ({ repoId, files }) => {
      let dir = await navigator.storage.getDirectory();
      for (const p of ['datasets', ...repoId.split('/')])
        dir = await dir.getDirectoryHandle(p, { create: true });
      for (const [path, b64] of Object.entries(files)) {
        const parts = path.split('/');
        let d = dir;
        for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p, { create: true });
        const w = await (await d.getFileHandle(parts.at(-1)!, { create: true })).createWritable();
        await w.write(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
        await w.close();
      }
    },
    { repoId, files },
  );
}
const OK = 'lab-e2e/ok';

/** Dựng dataset trong OPFS: `k` episode đã chốt, file đánh dấu (nếu có) và file thừa. */
async function seed(
  page: Page,
  repoId: string,
  k: number,
  marker: { phase: 'recording' | 'saving' | 'idle'; episode: number } | null,
  extra: readonly string[] = [],
): Promise<void> {
  await page.evaluate(
    async ({ repoId, k, marker, extra }) => {
      const enc = new TextEncoder();
      let dir = await navigator.storage.getDirectory();
      for (const p of ['datasets', ...repoId.split('/')])
        dir = await dir.getDirectoryHandle(p, { create: true });
      const put = async (path: string, body: string): Promise<void> => {
        const parts = path.split('/');
        let d = dir;
        for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p, { create: true });
        const f = await d.getFileHandle(parts.at(-1)!, { create: true });
        const w = await f.createWritable();
        await w.write(enc.encode(body));
        await w.close();
      };
      const info = {
        codebase_version: 'v3.0',
        fps: 30,
        robot_type: 'so101_follower',
        total_episodes: k,
        total_frames: k * 30,
        features: {},
      };
      await put('meta/info.json', JSON.stringify(info));
      await put('meta/tasks.parquet', 'x');
      for (let i = 0; i < k; i++) {
        const f = String(i).padStart(3, '0');
        await put(`data/chunk-000/file-${f}.parquet`, 'x');
        await put(`meta/episodes/chunk-000/file-${f}.parquet`, 'x');
      }
      if (marker !== null)
        await put('.faibotic/open.json', JSON.stringify({ version: 1, repoId, ...marker, at: 0 }));
      for (const p of extra) await put(p, 'x');
    },
    { repoId, k, marker, extra },
  );
}

/** Ghi từng file (nội dung giả) vào thư mục dataset trong OPFS, không thêm `info.json` hay file đánh dấu. */
async function seedRaw(page: Page, repoId: string, paths: readonly string[]): Promise<void> {
  await page.evaluate(
    async ({ repoId, paths }) => {
      let dir = await navigator.storage.getDirectory();
      for (const p of ['datasets', ...repoId.split('/')])
        dir = await dir.getDirectoryHandle(p, { create: true });
      for (const path of paths) {
        const parts = path.split('/');
        let d = dir;
        for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p, { create: true });
        const w = await (await d.getFileHandle(parts.at(-1)!, { create: true })).createWritable();
        await w.write(new TextEncoder().encode('x'));
        await w.close();
      }
    },
    { repoId, paths },
  );
}

/** Đường dẫn mọi file của một dataset trong OPFS. */
function files(page: Page, repoId: string): Promise<string[]> {
  return page.evaluate(async (repoId) => {
    let dir: FileSystemDirectoryHandle = await navigator.storage.getDirectory();
    try {
      for (const p of ['datasets', ...repoId.split('/')]) dir = await dir.getDirectoryHandle(p);
    } catch {
      return [];
    }
    const out: string[] = [];
    const walk = async (d: FileSystemDirectoryHandle, pre: string): Promise<void> => {
      for await (const [name, h] of (
        d as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }
      ).entries()) {
        if (h.kind === 'directory') await walk(h as FileSystemDirectoryHandle, `${pre}${name}/`);
        else out.push(`${pre}${name}`);
      }
    };
    await walk(dir, '');
    return out.sort();
  }, repoId);
}

/** Giữ khoá dataset như một tab Platform khác đang ghi (Web Locks cùng origin). */
async function holdLock(page: Page, repoId: string): Promise<void> {
  await page.evaluate(async (name) => {
    await new Promise<void>((held) => {
      void navigator.locks.request(name, () => {
        held();
        return new Promise<void>((r) => {
          (window as unknown as { releaseE2e: () => void }).releaseE2e = r;
        });
      });
    });
  }, `faibotic-dataset:${repoId}`);
}

async function releaseLock(page: Page): Promise<void> {
  await page.evaluate(() => (window as unknown as { releaseE2e: () => void }).releaseE2e());
}

async function open(page: Page): Promise<void> {
  await page.goto('/');
  await seedCrash(page, CRASH);
  await seed(page, OK, 1, null);
  await page.goto('/dataset');
  await expect(page.getByTestId(`storage-row-${CRASH}`)).toBeVisible();
}

test.describe('màn Dataset trên kho OPFS', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('dataset chết giữa chừng: xác nhận nêu episode bị loại, khôi phục giữ episode đã chốt', async ({
    page,
  }) => {
    const errors = watchConsole(page);
    await open(page);
    await expect(page.getByTestId(`storage-status-${CRASH}`)).toHaveText('Cần khôi phục');
    await expect(page.getByTestId(`storage-status-${OK}`)).toHaveText('Từ phiên trước');
    await expect(page.getByRole('button', { name: `Khôi phục ${OK}` })).toHaveCount(0);

    // Mở hộp xác nhận rồi bỏ: không file nào bị xoá.
    const before = await files(page, CRASH);
    await page.getByRole('button', { name: `Khôi phục ${CRASH}` }).click();
    const confirm = page.getByTestId('recover-confirm');
    await expect(page.getByTestId('recover-preview')).toContainText(
      'Giữ nguyên 3 episode đã lưu. Episode 3',
    );
    await expectNoSeriousA11y(page);
    await shot(page, 'dataset-khoi-phuc');
    await page.keyboard.press('Escape');
    await expect(confirm).toHaveCount(0);
    expect(await files(page, CRASH)).toEqual(before);

    await page.getByRole('button', { name: `Khôi phục ${CRASH}` }).click();
    await confirm.getByRole('button', { name: 'Khôi phục' }).click();
    await expect(page.getByTestId('recover-done')).toContainText(
      'Đã khôi phục: còn 3 episode, 9 khung. Đã loại episode 3.',
    );
    await expect(page.getByTestId(`storage-status-${CRASH}`)).toHaveText('Từ phiên trước');
    const after = await files(page, CRASH);
    expect(after).not.toContain('data/chunk-000/file-003.parquet');
    expect(after).not.toContain('.faibotic/open.json');
    expect(after).toContain('data/chunk-000/file-000.parquet');
    expect(after).toContain('meta/episodes/chunk-000/file-000.parquet');
    expect(after).toContain('meta/tasks.parquet');
    expect(after).toContain('meta/info.json');
    expect(errors).toEqual([]);
  });

  test('thư mục lạ (không dấu ghi dở, chưa chốt episode): Khôi phục báo tiếng Việt, file còn nguyên', async ({
    page,
  }) => {
    const LAY = 'lab-e2e/la';
    await page.goto('/');
    // File dataset không do Platform ghi dở (ví dụ bản chép thiếu meta/info.json), thêm một file tạm nên bảng
    // đánh dấu "Cần khôi phục".
    await seedRaw(page, LAY, [
      'data/chunk-000/file-000.parquet',
      'meta/tasks.parquet',
      'videos/observation.images.front/chunk-000/file-000.mp4',
      'data/chunk-000/file-001.parquet.crswap',
    ]);
    await page.goto('/dataset');
    await expect(page.getByTestId(`storage-status-${LAY}`)).toHaveText('Cần khôi phục');
    const before = await files(page, LAY);
    expect(before).toHaveLength(4);

    await page.getByRole('button', { name: `Khôi phục ${LAY}` }).click();
    const confirm = page.getByTestId('recover-confirm');
    await expect(page.getByTestId('recover-preview')).toContainText(
      'không phải dataset Platform đang ghi dở',
    );
    await expect(page.getByTestId('recover-preview')).toContainText('không xoá file nào');
    await confirm.getByRole('button', { name: 'Khôi phục' }).click();
    await expect(page.getByTestId('recover-failed')).toBeVisible();
    await expect(page.locator('[data-code="dataset.state"]')).toContainText(
      'Thư mục này không phải dataset Platform đang ghi dở',
    );
    await expectNoSeriousA11y(page);
    expect(await files(page, LAY)).toEqual(before);
    // Sau lỗi focus vẫn ở trong hộp (nút Khôi phục), nên Escape đóng được hộp.
    await expect(confirm.getByRole('button', { name: 'Khôi phục' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(confirm).toHaveCount(0);
    await expect(page.getByTestId(`storage-row-${LAY}`)).toBeVisible();
    expect(await files(page, LAY)).toEqual(before);
  });

  test('dọn hỏi xác nhận; tab khác giữ khoá thì báo tiếng Việt, không xoá; nhả khoá thì dọn được', async ({
    page,
  }) => {
    await open(page);
    await holdLock(page, OK);
    await page.getByRole('button', { name: `Dọn dữ liệu ${OK}` }).click();
    const confirm = page.getByTestId('clear-confirm');
    await confirm.getByRole('button', { name: 'Dọn dữ liệu' }).click();
    await expect(page.getByTestId('clear-failed')).toBeVisible();
    await expect(page.locator('[data-code="dataset.state"]')).toContainText(
      'Dataset đang được ghi ở tab Platform khác',
    );
    expect(await files(page, OK)).toContain('meta/info.json');
    // Sau lỗi focus ở nút Thử dọn lại; Escape đóng hộp mà không xoá gì, mở lại để thử tiếp.
    await expect(confirm.getByRole('button', { name: 'Thử dọn lại' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(confirm).toHaveCount(0);
    expect(await files(page, OK)).toContain('meta/info.json');
    await page.getByRole('button', { name: `Dọn dữ liệu ${OK}` }).click();
    await confirm.getByRole('button', { name: 'Dọn dữ liệu' }).click();
    await expect(page.getByTestId('clear-failed')).toBeVisible();

    await releaseLock(page);
    await confirm.getByRole('button', { name: 'Thử dọn lại' }).click();
    await expect(page.getByTestId('clear-done')).toContainText(OK);
    await expect(page.getByTestId(`storage-row-${OK}`)).toHaveCount(0);
    expect(await files(page, OK)).toEqual([]);
  });

  test('khôi phục khi tab khác đang ghi (giữ khoá): báo tiếng Việt, không xoá; nhả khoá thì khôi phục được', async ({
    page,
  }) => {
    await open(page);
    const before = await files(page, CRASH);
    await holdLock(page, CRASH);
    await page.getByRole('button', { name: `Khôi phục ${CRASH}` }).click();
    const confirm = page.getByTestId('recover-confirm');
    await expect(page.getByTestId('recover-preview')).toContainText('Episode 3');
    await confirm.getByRole('button', { name: 'Khôi phục' }).click();
    await expect(page.getByTestId('recover-failed')).toBeVisible();
    await expect(page.locator('[data-code="dataset.state"]')).toContainText(
      'Dataset đang được ghi ở tab Platform khác',
    );
    expect(await files(page, CRASH)).toEqual(before);
    await expect(page.getByTestId(`storage-status-${CRASH}`)).toHaveText('Cần khôi phục');
    await expectNoSeriousA11y(page);

    await releaseLock(page);
    await confirm.getByRole('button', { name: 'Khôi phục' }).click();
    await expect(page.getByTestId('recover-done')).toContainText('Đã loại episode 3');
    expect(await files(page, CRASH)).not.toContain('.faibotic/open.json');
  });

  test('kho đổi giữa lúc xem trước và lúc khôi phục: hiện kết quả thật khác bản xem trước', async ({
    page,
  }) => {
    await open(page);
    await page.getByRole('button', { name: `Khôi phục ${CRASH}` }).click();
    const confirm = page.getByTestId('recover-confirm');
    await expect(page.getByTestId('recover-preview')).toContainText('Episode 3');
    // Như một tab khác vừa dọn dấu ghi dở trong lúc hộp còn mở.
    await page.evaluate(async (repoId) => {
      let dir = await navigator.storage.getDirectory();
      for (const p of ['datasets', ...repoId.split('/'), '.faibotic'])
        dir = await dir.getDirectoryHandle(p);
      await dir.removeEntry('open.json');
    }, CRASH);
    await confirm.getByRole('button', { name: 'Khôi phục' }).click();
    await expect(page.getByTestId('recover-done')).toContainText('Đã khôi phục: còn 3 episode');
    await expect(page.getByTestId('recover-diff')).toContainText(
      'Xem trước: giữ 3 episode, loại episode 3. Thực tế: còn 3 episode, không loại episode nào.',
    );
    await expectNoSeriousA11y(page);
  });
});

for (const width of [1280, 1024, 390] as const) {
  for (const scheme of ['light', 'dark'] as const) {
    test(`dataset TUI.1 khôi phục ${width}px ${scheme === 'light' ? 'sáng' : 'tối'}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: scheme });
      await open(page);
      await page.getByRole('button', { name: `Khôi phục ${CRASH}` }).click();
      await expect(page.getByTestId('recover-preview')).toContainText('Episode 3');
      await expectNoSeriousA11y(page);
      await expectNoOverflow(page);
    });
  }
}

test('đang đọc kho: báo đang đọc (không báo rỗng), đọc xong mới hiện bảng', async ({ page }) => {
  await page.goto('/');
  await seed(page, OK, 1, null);
  // Giữ tệp wasm của parquet (kho OPFS cần nó để đọc dataset) tới khi test cho đi.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  await page.route('**/*parquet_wasm_bg*.wasm', async (route) => {
    await gate;
    await route.continue();
  });
  await page.goto('/dataset');
  await expect(page.getByTestId('dataset-loading')).toBeVisible();
  await expect(
    page.getByRole('heading', { level: 2, name: 'Đang đọc dataset trên máy…' }),
  ).toBeVisible();
  await expect(page.getByText('Chưa có dataset nào trên máy này')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Dừng khẩn' })).toBeVisible();
  await expectNoSeriousA11y(page);
  release();
  await expect(page.getByTestId(`storage-row-${OK}`)).toBeVisible();
  await expect(page.getByTestId('dataset-loading')).toHaveCount(0);
});

test('kho trống: đọc xong thì hiện trạng thái rỗng dẫn sang màn Ghi dữ liệu', async ({ page }) => {
  await page.goto('/dataset');
  await expect(
    page.getByRole('heading', { level: 2, name: 'Chưa có dataset nào trên máy này' }),
  ).toBeVisible();
  await expect(page.getByTestId('dataset-loading')).toHaveCount(0);
  await page.locator('main').getByRole('link', { name: 'Ghi dữ liệu' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Ghi dữ liệu');
});

test('TUI.2 khôi phục bằng bàn phím', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: `Khôi phục ${CRASH}` }).focus();
  await page.keyboard.press('Enter');
  const confirm = page.getByTestId('recover-confirm');
  await expect(confirm.getByRole('button', { name: 'Khôi phục' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('recover-done')).toContainText('Đã loại episode 3');
});
