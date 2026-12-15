// SPDX-License-Identifier: Apache-2.0
// Các bước của TD.1 dùng chung cho `d1.spec.ts` (TD.1, T2.9h) và `td.spec.ts` (TD.2, TD.3): thiết lập robot ảo
// và camera giả, mở dataset và teleop, ghi, lưu, chốt; lấy dataset khỏi OPFS; cho LeRobotDataset 0.6.1 load.
// Bước Python cần COMPAT_PYTHON (python có lerobot 0.6.1); thiếu thì bỏ qua bước đó.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Page } from '@playwright/test';
import { connectVirtual, goScreen, recordEpisode } from './helpers.ts';

const COMPAT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../tools/compat');

export async function setup(page: Page): Promise<void> {
  await page.goto('/thiet-bi');
  await connectVirtual(page, 'leader');
  await page
    .getByTestId('arm-follower')
    .getByRole('button', { name: /^Kết nối/ })
    .click();
  for (const role of ['leader', 'follower']) {
    await page
      .getByTestId(`arm-${role}`)
      .getByRole('button', { name: 'Dùng calibration mẫu' })
      .click();
    await expect(page.getByTestId(`arm-${role}-status`)).toContainText('Sẵn sàng');
  }
  await page.getByRole('combobox', { name: 'Tên', exact: true }).selectOption('up');
  await page.getByRole('combobox', { name: 'Nguồn camera' }).selectOption('fake');
  await page.getByRole('button', { name: 'Thêm camera' }).click();
  await expect(page.getByTestId('camera-up')).toBeVisible();
  await goScreen(page, 'Kiểm tra');
  await page.getByRole('button', { name: 'Quét lại servo' }).click();
  await expect(page.getByTestId('diag-summary')).toHaveText('6/6 servo trả lời bình thường.');
  await goScreen(page, 'Ghi dữ liệu');
}

export async function openAndTeleop(page: Page, repoId: string): Promise<void> {
  await page.getByLabel('Tên dataset trên Hugging Face').fill(repoId);
  await page.getByRole('button', { name: 'Mở dataset' }).click();
  await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'ready', {
    timeout: 10_000,
  });
  await page.getByRole('button', { name: 'Bắt đầu teleop' }).click();
  await expect(page.getByTestId('session-status')).toContainText('Đang teleop');
}

export async function record(page: Page, task: string, frames = 45): Promise<void> {
  await recordEpisode(page, task, frames);
}

export async function save(page: Page, saved: number): Promise<void> {
  await page.getByRole('button', { name: 'Dừng và lưu' }).click();
  await expect(page.getByTestId('record-saved')).toContainText(`Đã lưu: ${saved} episode`, {
    timeout: 10_000,
  });
}

export async function finalize(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Chốt dataset' }).click();
  await expect(page.getByTestId('record-phase')).toHaveAttribute('data-phase', 'closed', {
    timeout: 10_000,
  });
}

/** Lấy mọi file của dataset khỏi OPFS (`datasets/<ns>/<tên>`) rồi ghi ra thư mục. */
export async function exportOpfs(page: Page, repoId: string, out: string): Promise<string[]> {
  const files = await page.evaluate(async (id) => {
    const [ns, name] = id.split('/') as [string, string];
    const root = await navigator.storage.getDirectory();
    const dir = await (await root.getDirectoryHandle('datasets')).getDirectoryHandle(ns);
    const res: Record<string, string> = {};
    const walk = async (d: FileSystemDirectoryHandle, prefix: string): Promise<void> => {
      const entries = (d as unknown as { values(): AsyncIterable<FileSystemHandle> }).values();
      for await (const h of entries) {
        const p = `${prefix}${h.name}`;
        if (h.kind === 'directory') await walk(h as FileSystemDirectoryHandle, `${p}/`);
        else {
          const buf = new Uint8Array(
            await (await (h as FileSystemFileHandle).getFile()).arrayBuffer(),
          );
          let bin = '';
          for (let i = 0; i < buf.length; i += 0x8000)
            bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
          res[p] = btoa(bin);
        }
      }
    };
    await walk(await dir.getDirectoryHandle(name), '');
    return res;
  }, repoId);
  for (const [p, b64] of Object.entries(files)) {
    const full = join(out, p);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, Buffer.from(b64, 'base64'));
  }
  return Object.keys(files).sort();
}

/** LeRobotDataset 0.6.1 load bằng PyAV và torchcodec; trả JSON của bộ kiểm. */
export function lerobotLoad(root: string, repoId: string, episodes: number): string {
  const py = process.env['COMPAT_PYTHON'];
  if (!py) return 'bỏ qua: chưa có COMPAT_PYTHON';
  return execFileSync(
    py,
    [
      '-m',
      'faibotic_compat.load_dataset',
      root,
      '--repo-id',
      repoId,
      '--episodes',
      String(episodes),
    ],
    { cwd: COMPAT, encoding: 'utf8', timeout: 180_000 },
  );
}

/** TD.1 từ đầu tới chốt: thiết bị, kiểm tra, calibration mẫu, teleop, ghi 3 episode có video, chốt dataset. */
export async function recordThreeAndFinalize(page: Page, repoId: string): Promise<void> {
  await setup(page);
  await openAndTeleop(page, repoId);
  for (const [i, task] of ['Gắp khối đỏ', 'Gắp khối xanh', 'Gắp khối đỏ'].entries()) {
    await record(page, task);
    await save(page, i + 1);
  }
  await finalize(page);
}
