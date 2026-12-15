// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  COLOR_NAMES,
  TEXT_PAIRS,
  UI_PAIRS,
  colors,
  contrastRatio,
  effects,
  fonts,
  primitives,
  radius,
  semantic,
  type ColorScheme,
  type SemanticMap,
} from './index.ts';
import fontsCss from './fonts.css?raw';
import json from './tokens.json';
import css from './tokens.css?raw';

/** Đọc các khai báo `--tên: giá trị;` trong một khối CSS. */
function vars(block: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of block.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)) {
    if (m[1] !== undefined && m[2] !== undefined) out.set(m[1], m[2].trim());
  }
  return out;
}

/** Khối CSS sau chú thích `marker` (bỏ qua mọi `{` trước đó). */
function block(marker: string, selector: string): string {
  const at = css.indexOf(marker);
  expect(at, `thiếu ${marker}`).toBeGreaterThanOrEqual(0);
  const start = css.indexOf(selector, at);
  expect(start, `thiếu khối ${selector}`).toBeGreaterThanOrEqual(0);
  const open = css.indexOf('{', start);
  const close = css.indexOf('}', open);
  return css.slice(open + 1, close);
}

describe('ui-tokens', () => {
  it('giá trị thương hiệu theo design system web lean', () => {
    expect(colors.light.bg).toBe('#f5f5f7');
    expect(colors.light.fg).toBe('#1a1a2e');
    expect(colors.light.accent).toBe('#c2410c');
    expect(colors.light.primary).toBe('#0849ac');
    expect(radius.base).toBe('0.875rem');
    expect(fonts.sans).toContain('Montserrat');
    expect(fonts.mono).toContain('JetBrains Mono');
  });

  it('lớp primitive trong CSS khớp TypeScript', () => {
    const found = vars(block('Lớp 1: primitive', ':root'));
    for (const [name, value] of Object.entries(primitives)) {
      expect(found.get(`p-${name}`), `--p-${name}`).toBe(value);
    }
  });

  it('lớp semantic chỉ trỏ về primitive, khớp TypeScript ở cả ba khối', () => {
    const blocks: [string, string, SemanticMap][] = [
      ['semantic, sáng', ':root', semantic.light],
      ['semantic, tối theo hệ thống', ":root:not([data-theme='light'])", semantic.dark],
      ['semantic, tối ép', ":root[data-theme='dark']", semantic.dark],
    ];
    for (const [marker, selector, map] of blocks) {
      const found = vars(block(marker, selector));
      for (const name of COLOR_NAMES) {
        expect(found.get(name), `${selector} --${name}`).toBe(`var(--p-${map[name]})`);
      }
    }
  });

  it('token hiệu ứng (glass, bóng, lưới) trong CSS và JSON khớp TypeScript', () => {
    const blocks: [string, string, Readonly<Record<string, string>>][] = [
      ['semantic, sáng', ':root', effects.light],
      ['semantic, tối theo hệ thống', ":root:not([data-theme='light'])", effects.dark],
      ['semantic, tối ép', ":root[data-theme='dark']", effects.dark],
    ];
    for (const [marker, selector, map] of blocks) {
      const found = vars(block(marker, selector));
      for (const [name, value] of Object.entries(map)) {
        expect(found.get(name), `${selector} --${name}`).toBe(value);
      }
    }
    expect(json.effects).toEqual(effects);
  });

  it('bản JSON cho web khớp TypeScript', () => {
    expect(json.primitives).toEqual(primitives);
    expect(json.colors).toEqual(colors);
    expect(json.semantic).toEqual(semantic);
  });

  it('phông tự đóng gói, không gọi nguồn ngoài, có bộ ký tự tiếng Việt', () => {
    expect(fontsCss).not.toMatch(/https?:/);
    expect(fontsCss).toContain("url('../fonts/montserrat/montserrat-vietnamese-400-normal.woff2')");
    expect(fontsCss).toContain(
      "url('../fonts/jetbrains-mono/jetbrains-mono-vietnamese-400-normal.woff2')",
    );
  });

  for (const scheme of ['light', 'dark'] as const satisfies readonly ColorScheme[]) {
    const p = colors[scheme];
    it(`chữ đạt 4,5:1 ở chế độ ${scheme}`, () => {
      for (const [fg, bg] of TEXT_PAIRS) {
        expect(contrastRatio(p[fg], p[bg]), `${fg} trên ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    });
    it(`viền và vòng focus đạt 3:1 ở chế độ ${scheme}`, () => {
      for (const [fg, bg] of UI_PAIRS) {
        expect(contrastRatio(p[fg], p[bg]), `${fg} trên ${bg}`).toBeGreaterThanOrEqual(3);
      }
    });
  }

  it('contrastRatio đúng với hai mốc đã biết', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#777777', '#777777')).toBeCloseTo(1, 5);
  });
});
