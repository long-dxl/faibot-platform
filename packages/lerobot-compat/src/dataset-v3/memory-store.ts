// SPDX-License-Identifier: Apache-2.0
// Kho file trong bộ nhớ (test, xem trước); OPFS là việc của bản sau.
import type { DatasetStore } from '@faibotic/contracts';

/** `DatasetStore` giữ file trong `Map`. */
export class MemoryStore implements DatasetStore {
  readonly files = new Map<string, Uint8Array>();
  write(path: string, data: Uint8Array): Promise<void> {
    this.files.set(path, data.slice());
    return Promise.resolve();
  }
  read(path: string): Promise<Uint8Array | null> {
    return Promise.resolve(this.files.get(path)?.slice() ?? null);
  }
  remove(path: string): Promise<void> {
    this.files.delete(path);
    return Promise.resolve();
  }
  list(prefix: string): Promise<string[]> {
    return Promise.resolve([...this.files.keys()].filter((p) => p.startsWith(prefix)).sort());
  }
}
