// SPDX-License-Identifier: Apache-2.0
// Test đơn vị của Studio chạy trong Node; giao diện được kiểm bằng Playwright ở e2e/.
import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: '@faibotic/studio',
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'],
  },
});
