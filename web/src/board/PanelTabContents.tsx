import type { ComponentProps } from "react";

import { ErrorBoundary } from "../app/ErrorBoundary";
import { AnnotationPanel } from "./annotations/AnnotationPanel";

/*
 * 右のパネルのタブの中身（`BoardPage` の `panelTabs`）。
 *
 * **パネルは 1 枚ずつ境界で包む**（ADR 0027）。落ちたのが 1 枚でも外側で
 * 受けると、キャンバスごと外れて未保存のブレストが消える。
 */

/** 「絵解いた」タブ。注釈の一覧。 */
export function AnnotationsTabContent(props: ComponentProps<typeof AnnotationPanel>) {
  return (
    <ErrorBoundary name="「絵解いた」パネル" recovery="remount">
      <AnnotationPanel {...props} />
    </ErrorBoundary>
  );
}
