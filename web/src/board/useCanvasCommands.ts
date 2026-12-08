import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { useCallback, useMemo } from "react";

import { createTable, tableCenter } from "../excalidraw/table";
import type { CanvasAnnotations } from "./useCanvasAnnotations";

type Options = {
  api: ExcalidrawImperativeAPI | null;
  currentElements: CanvasAnnotations["currentElements"];
  updateElements: CanvasAnnotations["updateElements"];
  /** スマホで全面に開いたパネルを閉じる（#199）。 */
  closePhonePanel: () => void;
};

export type CanvasCommands = {
  addTable: () => void;
  openSearch: () => void;
  focusFrame: (frameId: string) => void;
};

/**
 * Excalidraw の既定のサイドバーと、その中の検索のタブの名前。ライブラリは
 * 定数（`DEFAULT_SIDEBAR` / `CANVAS_SEARCH_TAB`）を公開していないので写す。
 * 変わると検索の面が開かなくなり、`web/e2e/canvasSearch.spec.ts` が落ちる。
 */
const SEARCH_SIDEBAR = { name: "default", tab: "search" } as const;

/**
 * 検索の面の入力欄。ライブラリの `CLASSES.SEARCH_MENU_INPUT_WRAPPER` は公開されて
 * いないので写す。変わると開き直したときに焦点が戻らず、
 * `web/e2e/canvasSearch.spec.ts` が落ちる。
 */
const SEARCH_INPUT = ".excalidraw .layer-ui__search-inputWrapper input";

/**
 * キャンバスに対して etoki のメニューやパネルから行う操作。
 *
 * 返す束は `useMemo` で同一性を保つ。`addTable` と `openSearch` はキャンバスの
 * メニュー（`useMemo` で持つ、ADR 0065）の依存に入る。
 */
export function useCanvasCommands({
  api,
  currentElements,
  updateElements,
  closePhonePanel,
}: Options): CanvasCommands {
  /**
   * 表を 1 つ置く（ADR 0069）。
   *
   * **ダイアログを挟まない。** 描いている最中の操作なので、手数の少なさが
   * そのまま値打ちになる。大きさは固定で、足りなければ複製やセルの追加で
   * 広げる。置くだけで保存はしない。確定させるのは人間の保存操作だけ。
   *
   * 置いた表は group ごと選んでおく。そのまま動かしたり、消したりできる。
   */
  const addTable = useCallback(() => {
    if (!api) return;

    const { scrollX, scrollY, zoom, width, height } = api.getAppState();
    const table = createTable(
      tableCenter({ scrollX, scrollY, zoom: zoom.value, width, height }),
    );
    updateElements([...currentElements(), ...table]);

    const groupId = table[0]?.groupIds?.[0];
    if (groupId !== undefined) {
      // 選択を渡す `updateScene` はツールを切り替えない。矩形ツールのまま置くと、
      // 次のポインター操作で選択が外れて新しい矩形を描いてしまい、置いた直後に
      // 表を動かせない。
      api.setActiveTool({ type: "selection" });
      api.updateScene({
        appState: {
          selectedElementIds: Object.fromEntries(table.map((el) => [el.id, true])),
          selectedGroupIds: { [groupId]: true },
        },
      } as never);
    }
  }, [api, currentElements, updateElements]);

  /**
   * キャンバスの中の文字を探す面を開く（#454）。メニューの項目を etoki が持つ
   * 理由は `BoardMenu`。**面はライブラリのものを開く。** 面の中の文言は 0.18.1 の
   * ja-JP に訳が無く、英語のまま残る。
   *
   * **開くだけにする（`force`）。** 開いていたら閉じる切り替えにすると、開いた
   * まま押したときにメニューの名前と逆のことが起きる。
   *
   * **入力欄への焦点は、開いていたときも入れ直す。** 初めて開くときはライブラリが
   * 描くときに入れるが、0.18.1 は同じ面を開き直しても入れない。開いたままキャンバスを
   * 触ってから押すと、もう一度入力欄を押すことになる。ライブラリの既定の項目と同じく、
   * 打ってあった語は選んで、打てば置き換わるようにする。面が描かれてから探すので、
   * 次のフレームまで待つ。
   */
  const openSearch = useCallback(() => {
    if (!api) return;
    api.toggleSidebar({ ...SEARCH_SIDEBAR, force: true });
    requestAnimationFrame(() => {
      const input = document.querySelector<HTMLInputElement>(SEARCH_INPUT);
      input?.focus();
      input?.select();
    });
  }, [api]);

  /**
   * キャンバスをそのフレームへ寄せて選択する。
   *
   * パネルの項目とキャンバスのフレームを結ぶ唯一の手段（ADR 0022）。
   * `sceneSignature` が appState から見るのは背景色だけで、選択とスクロールは
   * 見ないので、これで未保存にはならない。
   */
  const focusFrame = useCallback(
    (frameId: string) => {
      if (!api) return;
      const frame = currentElements().find((el) => el.id === frameId);
      if (!frame) return;

      // スマホでは全面のパネルがキャンバスを隠しているので閉じる（#199）。
      // 詳細を閉じてから寄せる（`AnnotationDetail`）のと同じ理由。
      closePhonePanel();
      api.updateScene({ appState: { selectedElementIds: { [frameId]: true } } } as never);
      api.scrollToContent(frame as never, { fitToContent: true, animate: true });
    },
    [api, currentElements, closePhonePanel],
  );

  return useMemo(
    () => ({ addTable, openSearch, focusFrame }),
    [addTable, openSearch, focusFrame],
  );
}
