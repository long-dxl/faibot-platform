// SPDX-License-Identifier: Apache-2.0
import type { ArmRole } from '@faibotic/contracts';
import { useState } from 'react';
import { useStudio } from '../runtime/use-studio.ts';

/** Tay đang chọn trên màn: giữ lựa chọn của người dùng nếu tay đó còn kết nối, không thì lấy tay đầu. */
export function useRole(): [ArmRole | null, readonly ArmRole[], (r: ArmRole) => void] {
  const arms = useStudio((s) => s.arms);
  const roles = (['follower', 'leader'] as const).filter((r) => arms[r] !== undefined);
  const [picked, setPicked] = useState<ArmRole>('follower');
  const role = roles.includes(picked) ? picked : (roles[0] ?? null);
  return [role, roles, setPicked];
}
