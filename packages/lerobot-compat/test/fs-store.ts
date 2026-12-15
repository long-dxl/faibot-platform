// SPDX-License-Identifier: Apache-2.0
// Kho file trên đĩa cho test Node (trình duyệt dùng OPFS).
/// <reference types="node" />
import { mkdir, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import type { DatasetStore } from '@faibotic/contracts';

/** `DatasetStore` ghi vào một thư mục. */
export class FsStore implements DatasetStore {
  constructor(private readonly root: string) {}
  async write(path: string, data: Uint8Array): Promise<void> {
    const full = join(this.root, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, data);
  }
  async read(path: string): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await readFile(join(this.root, path)));
    } catch {
      return null;
    }
  }
  async remove(path: string): Promise<void> {
    await rm(join(this.root, path), { force: true });
    // Như OpfsDatasetStore: xoá thư mục cha vừa rỗng, không tới gốc (rmdir chỉ xoá thư mục rỗng).
    for (
      let d = dirname(join(this.root, path));
      d !== this.root && d.startsWith(this.root);
      d = dirname(d)
    ) {
      try {
        await rmdir(d);
      } catch {
        return;
      }
    }
  }
  async list(prefix: string): Promise<string[]> {
    const entries = await readdir(this.root, { recursive: true, withFileTypes: true }).catch(
      () => [],
    );
    return entries
      .filter((e) => e.isFile())
      .map((e) => relative(this.root, join(e.parentPath, e.name)).split(sep).join('/'))
      .filter((p) => p.startsWith(prefix))
      .sort();
  }
}
