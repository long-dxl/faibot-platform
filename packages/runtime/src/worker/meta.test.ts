// SPDX-License-Identifier: Apache-2.0
// Nhánh `faibot_m1_lite` của `lerobotDatasetMeta`: dựng theo `v0_6_1.m1LiteDatasetMeta`, kiểm bằng `checkM1LiteMeta`.
import { createM1LitePlugin, M1_LITE_TRAM_BAN_FEATURES } from '@faibotic/hal';
import { v0_6_1 } from '@faibotic/lerobot-compat';
import { describe, expect, it } from 'vitest';
import { lerobotDatasetMeta } from './meta.ts';

describe('m1lite.meta: dataset bản gọn qua v0_6_1.m1LiteDatasetMeta / checkM1LiteMeta', () => {
  const follower = createM1LitePlugin();
  const full = v0_6_1.M1_LITE_CAMERAS.map((c) => ({ ...c, fps: 30 }));

  it('m1lite.meta.canon: đủ 3 camera → trùng m1LiteDatasetMeta (gồm codec), qua checkM1LiteMeta', () => {
    const meta = lerobotDatasetMeta({ repoId: 'lab/m1lite', fps: 30, follower, cameras: full });
    expect(meta).toEqual(v0_6_1.m1LiteDatasetMeta({ repoId: 'lab/m1lite', fps: 30 }));
    expect(() => v0_6_1.checkM1LiteMeta(meta)).not.toThrow();
  });

  it('m1lite.meta.reject: camera quy ước sai kích thước → runtime.invalid_argument kèm camera và cỡ cần; fps ngoài 30/15 → ném M1LiteDatasetError', () => {
    const bad = full.map((c, i) => (i === 0 ? { ...c, width: 320 } : c));
    // camera sai kích thước: lỗi có mã, chi tiết camera và cỡ cần (Studio báo câu riêng)
    let err: unknown = null;
    try {
      lerobotDatasetMeta({ repoId: 'lab/m1lite', fps: 30, follower, cameras: bad });
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({
      code: 'runtime.invalid_argument',
      error: {
        detail: {
          field: 'camera',
          reason: 'm1_lite_camera_size',
          camera: 'forward',
          width: 320,
          height: 480,
          wantWidth: 640,
          wantHeight: 480,
        },
      },
    });
    expect(() =>
      lerobotDatasetMeta({ repoId: 'lab/m1lite', fps: 25, follower, cameras: full }),
    ).toThrow(v0_6_1.M1LiteDatasetError);
  });

  it('m1lite.meta.partial: ít camera hơn (robot ảo) → vector và codec theo quy ước, camera theo phiên', () => {
    const meta = lerobotDatasetMeta({ repoId: 'lab/m1lite', fps: 15, follower, cameras: [] });
    const canon = v0_6_1.m1LiteDatasetMeta({ repoId: 'lab/m1lite', fps: 15 });
    expect(Object.keys(meta.features)).toEqual(['action', 'observation.state']);
    expect(meta.features['action']).toEqual(canon.features['action']);
    expect(meta.video).toEqual(canon.video);
  });
});

describe('m1lite.mode.meta: dataset trạm bàn 12 chiều', () => {
  const follower = createM1LitePlugin({ mode: 'tram_ban' });
  const full = v0_6_1.M1_LITE_CAMERAS.map((c) => ({ ...c, fps: 30 }));

  it('mode.meta.canon: robot_type faibot_m1_lite_tram_ban, action/state [12] đúng 12 khoá tay, 3 camera, qua checkM1LiteMeta', () => {
    const meta = lerobotDatasetMeta({ repoId: 'lab/tram', fps: 30, follower, cameras: full });
    expect(meta).toEqual(
      v0_6_1.m1LiteDatasetMeta({ repoId: 'lab/tram', fps: 30, mode: 'tram_ban' }),
    );
    expect(meta.robotType).toBe('faibot_m1_lite_tram_ban');
    expect(meta.features['action']).toEqual({
      dtype: 'float32',
      shape: [12],
      names: [...M1_LITE_TRAM_BAN_FEATURES],
    });
    expect(v0_6_1.checkM1LiteMeta(meta).mode).toBe('tram_ban');
  });

  it('mode.meta.reject: loại trạm bàn mà khớp lệch 12 khoá → ném, không ghi dataset sai tên', () => {
    const wrong = { ...createM1LitePlugin(), type: 'faibot_m1_lite_tram_ban' };
    expect(() =>
      lerobotDatasetMeta({ repoId: 'lab/x', fps: 30, follower: wrong, cameras: full }),
    ).toThrow(/lệch thứ tự dataset bản gọn/);
  });
});
