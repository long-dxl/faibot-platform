// SPDX-License-Identifier: Apache-2.0
// Vitest mặc định bỏ nội dung CSS; bật xử lý để test đọc được `tokens.css?raw`.
import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: '@faibotic/ui-tokens',
    environment: 'node',
    css: { include: [/(tokens|fonts)\.css/] },
  },
});
