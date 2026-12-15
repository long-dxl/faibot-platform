// SPDX-License-Identifier: Apache-2.0
// Chọn Chrome và Edge stable cộng 2 bản chính trước đó từ dữ liệu công bố của hai hãng.
import { describe, expect, it } from 'vitest';
import { compareVersions, parsePackages, pickChrome, pickEdge } from '../browser-versions.mjs';

const cft = (v: string) => ({
  version: v,
  downloads: {
    chrome: [
      { platform: 'mac-arm64', url: `https://cft.example/${v}/mac-arm64/chrome-mac-arm64.zip` },
      { platform: 'linux64', url: `https://cft.example/${v}/linux64/chrome-linux64.zip` },
    ],
  },
});
const LKG = { channels: { Stable: { version: '158.0.8127.36' }, Beta: { version: '159.0.1.1' } } };
const PER_MILESTONE = {
  milestones: {
    '155': cft('155.0.1.1'),
    '156': cft('156.0.8078.80'),
    '157': cft('157.0.8103.78'),
    '158': cft('158.0.8127.36'),
    '159': cft('159.0.8154.13'),
  },
};

const stanza = (v: string, sha = 'ab'.repeat(32), pkg = 'microsoft-edge-stable') =>
  [
    `Package: ${pkg}`,
    `Version: ${v}-1`,
    'Architecture: amd64',
    'Description: The web browser',
    ' continued line',
    `Filename: pool/main/m/${pkg}/${pkg}_${v}-1_amd64.deb`,
    `SHA256: ${sha}`,
  ].join('\n');
const PACKAGES = [
  stanza('156.0.4314.10'),
  stanza('156.0.4314.58'),
  stanza('157.0.4341.60'),
  stanza('158.0.4370.9'),
  stanza('158.0.4370.33'),
  stanza('158.0.4370.100'),
  stanza('159.0.1.1', 'cd'.repeat(32), 'microsoft-edge-beta'),
  stanza('155.0.1.1'),
].join('\n\n');

describe('browsers.chrome', () => {
  it('stable theo last-known-good, cộng 2 bản chính trước; gói linux64; bỏ beta', () => {
    expect(pickChrome(LKG, PER_MILESTONE)).toEqual([
      {
        browser: 'chrome',
        major: 158,
        version: '158.0.8127.36',
        url: 'https://cft.example/158.0.8127.36/linux64/chrome-linux64.zip',
        sha256: '',
      },
      expect.objectContaining({ major: 157, version: '157.0.8103.78' }),
      expect.objectContaining({ major: 156, version: '156.0.8078.80' }),
    ]);
  });

  it('thiếu bản chính hoặc thiếu Stable thì lỗi, không âm thầm rút ngắn ma trận', () => {
    const { ['156']: _, ...rest } = PER_MILESTONE.milestones;
    expect(() => pickChrome(LKG, { milestones: rest })).toThrow(/thiếu bản 156/);
    expect(() => pickChrome({ channels: {} }, PER_MILESTONE)).toThrow(/Stable/);
  });
});

describe('browsers.edge', () => {
  it('mỗi bản chính lấy bản mới nhất theo số (100 > 33 > 9), kèm SHA-256 của kho', () => {
    expect(pickEdge(PACKAGES)).toEqual([
      {
        browser: 'msedge',
        major: 158,
        version: '158.0.4370.100',
        url: 'https://packages.microsoft.com/repos/edge/pool/main/m/microsoft-edge-stable/microsoft-edge-stable_158.0.4370.100-1_amd64.deb',
        sha256: 'ab'.repeat(32),
      },
      expect.objectContaining({ major: 157, version: '157.0.4341.60' }),
      expect.objectContaining({ major: 156, version: '156.0.4314.58' }),
    ]);
  });

  it('bỏ gói beta và khối không có SHA-256 hợp lệ; thiếu bản chính thì lỗi', () => {
    expect(pickEdge(PACKAGES).some((e) => e.major === 159)).toBe(false);
    const noSha = [stanza('158.0.1.1', 'xyz'), stanza('157.0.1.1'), stanza('156.0.1.1')].join(
      '\n\n',
    );
    expect(() => pickEdge(noSha)).toThrow(/thiếu bản 156|thiếu bản 155/);
    expect(() => pickEdge([stanza('158.0.1.1'), stanza('156.0.1.1')].join('\n\n'))).toThrow(
      /thiếu bản 157/,
    );
  });

  it('parsePackages đọc trường, bỏ dòng tiếp nối', () => {
    const [p] = parsePackages(stanza('158.0.1.2'));
    expect(p).toMatchObject({ Package: 'microsoft-edge-stable', Version: '158.0.1.2-1' });
    expect(compareVersions('158.0.4370.100', '158.0.4370.33')).toBeGreaterThan(0);
    expect(compareVersions('1.2-1', '1.2-9')).toBe(0);
  });
});
