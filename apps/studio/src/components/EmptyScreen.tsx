// SPDX-License-Identifier: Apache-2.0
// Một màn ở trạng thái rỗng: tiêu đề, mục đích, việc cần làm trước.
import type { Ref } from 'react';
import type { Screen } from '../app/routes.ts';
import { NeedArm } from './NeedArm.tsx';
import { PageHead } from './PageHead.tsx';

export function EmptyScreen({
  screen,
  headingRef,
}: {
  readonly screen: Screen;
  readonly headingRef?: Ref<HTMLHeadingElement> | undefined;
}) {
  return (
    <>
      <PageHead screen={screen} headingRef={headingRef} />
      <NeedArm screen={screen} />
    </>
  );
}
