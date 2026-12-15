// SPDX-License-Identifier: Apache-2.0
// Tên chunk `hub-lib` khớp nhóm ngân sách trong tooling/bundle-budget.json.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { chunkName } from './chunks.ts';

describe('chunkName', () => {
  it('gom @huggingface/* (pnpm và node_modules phẳng, cả dấu \\ của Windows) vào hub-lib', () => {
    for (const id of [
      '/r/node_modules/.pnpm/@huggingface+hub@2.17.11/node_modules/@huggingface/hub/dist/browser/index.js',
      '/r/node_modules/.pnpm/@huggingface+tasks@0.22.22/node_modules/@huggingface/tasks/dist/esm/index.js',
      '/r/node_modules/@huggingface/hub/dist/browser/index.js',
      'C:\\r\\node_modules\\@huggingface\\hub\\dist\\index.js',
    ]) {
      expect(chunkName(id), id).toBe('hub-lib');
    }
  });

  it('không đụng mã khác', () => {
    for (const id of [
      '/r/packages/hub/src/committer.ts',
      '/r/apps/studio/src/huggingface/login.ts',
      '/r/apps/studio/src/twin/twin-scene.ts',
      '/r/node_modules/.pnpm/@types+three@0.187.0/node_modules/@types/three/index.d.ts',
    ]) {
      expect(chunkName(id), id).toBeNull();
    }
  });

  it('gom three và three/examples vào twin-three (dùng chung cảnh SO-101 và M1)', () => {
    for (const id of [
      '/r/node_modules/.pnpm/three@0.187.0/node_modules/three/build/three.module.js',
      '/r/node_modules/.pnpm/three@0.187.0/node_modules/three/examples/jsm/loaders/GLTFLoader.js',
      'C:\\r\\node_modules\\three\\examples\\jsm\\controls\\OrbitControls.js',
    ]) {
      expect(chunkName(id), id).toBe('twin-three');
    }
  });

  it('tên chunk twin-three khớp nhóm ngân sách, không khớp nhóm twin của cảnh', () => {
    const budget = JSON.parse(
      readFileSync(new URL('../../../../tooling/bundle-budget.json', import.meta.url), 'utf8'),
    ) as { workers: { name: string; match: string }[] };
    const group = budget.workers.find((w) => w.name === 'twin-three');
    expect(group).toBeDefined();
    expect(new RegExp(group!.match).test('dist/assets/twin-three-Ab12_cd.js')).toBe(true);
    const twin = budget.workers.find((w) => w.name === 'twin');
    expect(new RegExp(twin!.match).test('dist/assets/twin-three-Ab12_cd.js')).toBe(false);
  });

  it('tên chunk khớp nhóm hub-lib của ngân sách bundle', () => {
    const budget = JSON.parse(
      readFileSync(new URL('../../../../tooling/bundle-budget.json', import.meta.url), 'utf8'),
    ) as { workers: { name: string; match: string }[] };
    const group = budget.workers.find((w) => w.name === 'hub-lib');
    expect(group).toBeDefined();
    expect(new RegExp(group!.match).test('dist/assets/hub-lib-Ab12_cd.js')).toBe(true);
  });
});
