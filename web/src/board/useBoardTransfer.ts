import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  type MutableRefObject,
} from "react";

import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

import { sceneFileUnreadableFailure, type Failure } from "../api/errorMessage";
import type { AnnotationStatus } from "../api/types";
import type { SceneElement } from "../excalidraw/annotation";
import {
  exportFileName,
  readSceneFile,
  remapImportedAnnotationIds,
  remapImportedFileIds,
  sceneJSON,
  type ImportedScene,
} from "../excalidraw/transfer";
import { log } from "../app/logger";
import type { Exclusion } from "./exclusion";

type Options = {
  api: ExcalidrawImperativeAPI | null;
  /** 書き出すファイルの名前の元。 */
  boardName: string;
  exclusive: Exclusion;
  /** 未保存かどうか。**待ちを挟んで読むので ref 側から**（`useDirtyScene`）。 */
  isDirty: () => boolean;
  /**
   * 保存済みの注釈と、その 3 状態（`useAnnotationStates`）。作成済みの絵があるかを
   * 訊く前に数える。**読むのは訊く時点の値**で、押した時点の値ではない（下の
   * `latestAnnotations`）。
   */
  annotations: readonly AnnotationStatus[];
  updateElements: (next: SceneElement[], appState?: Record<string, unknown>) => void;
  onError: (failure: Failure) => void;
};

/**
 * draft issue を作成した絵の数。作成済みと変更ありを数える。
 *
 * **どちらも GitHub にものがあり、取り込むとその印が外れる。** 取り込んだ絵には
 * 新しい ID を振るので（ADR 0045）、同じ囲みでも未作成から始まる。
 *
 * **一覧が壊れていても投げない。** 投げると取り込みが何も言わずに止まる（呼ぶ側は
 * `void` で捨てる）。読めない要素は数えない（`railBadgesOf` と同じ読み方）。
 */
function createdCount(annotations: readonly AnnotationStatus[]): number {
  if (!Array.isArray(annotations)) return 0;
  let count = 0;
  // 契約の外の値（null など）も来うるものとして読む。
  for (const a of annotations as readonly (Partial<AnnotationStatus> | null)[]) {
    if (a?.state === "created" || a?.state === "changed") count++;
  }
  return count;
}

/**
 * 取り込む前に訊く文。失うものが無ければ null（訊かない）。
 *
 * **失うものを言い分け、1 つの確認にまとめる**（`useBoardNavigation` の
 * `discardMessage` と同じ形）。2 つに分けると、片方に答えたあとでもう片方が出て、
 * 何に答えたのかが崩れる。
 */
function importConfirmMessage(unsaved: boolean, created: number): string | null {
  if (!unsaved && created === 0) return null;
  let message = "取り込むと、いまキャンバスにある内容は置き換わります。";
  if (unsaved) message += "未保存の変更は失われます。";
  if (created > 0) {
    // 「作成し直すと」と条件を付けるのは、別のボードから持ってきたファイルなら
    // 作っても重なるものが無いため。どこから来たかは etoki には分からない
    // （ADR 0045）。
    message +=
      `このボードには draft issue を作成した絵が ${created} 件あります。` +
      "取り込んだ絵は同じ囲みでも未作成から始まり、作成し直すと GitHub の draft issue が重複します。";
  }
  return message;
}

export type BoardTransfer = {
  /** 取り込むファイルを選ばせる隠し `<input>`。押す口はボタン 1 つ。 */
  fileInput: MutableRefObject<HTMLInputElement | null>;
  exportScene: () => void;
  importScene: (file: File) => Promise<void>;
};

/**
 * ボードの持ち出しと取り込み（ADR 0045、#146 で `BoardPage` から切り出し）。
 *
 * **口は etoki のメニュー 1 つに寄せる。** ライブラリのメニュー側は閉じてある
 * （`BoardCanvas` の `UI_OPTIONS`）。
 */
export function useBoardTransfer({
  api,
  boardName,
  exclusive,
  isDirty,
  annotations,
  updateElements,
  onError,
}: Options): BoardTransfer {
  // 訊く時点で読む保存済みの注釈。取り込みはファイルを読む待ちを挟むので、押した
  // 時点の値を握ったままだと、読むあいだに届いた状態を見ずに訊く（開いた直後は
  // まだ届いていない）。描画のたびに置き直す。置き直しは commit の中で済ませる
  // （`useLayoutEffect`）。passive な `useEffect` は描画のあとに回るので、状態が
  // 届いた描画とファイルを読み終えた時点が近いと、置き直す前の値で訊きうる。
  const latestAnnotations = useRef(annotations);
  useLayoutEffect(() => {
    latestAnnotations.current = annotations;
  });

  /**
   * いまのキャンバスを `.excalidraw` として書き出す。
   *
   * **保存済みシーンではなくキャンバスから出す。** 保存済みから出すと、未保存の
   * 描き足しが黙って落ちる（中核思想 3）。**未保存でも押させる。** 入力は 1 つ
   * しかないので、解釈のように揃うまで待たせる理由が無い（ADR 0018 との違い）。
   */
  const exportScene = useCallback(() => {
    if (!api) return;

    // 下の帯に出ている大きさが、そのまま書き出したファイルの大きさになる
    // （どちらも画像込み）。保存が送るのは画像を抜いたシーンなので、保存の
    // バイト列とは違う（ADR 0074）。
    const url = URL.createObjectURL(
      new Blob([sceneJSON(api)], { type: "application/json" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = exportFileName(boardName);
    // DOM に入っていない a のクリックを無視するブラウザがあるので、一度入れる。
    document.body.appendChild(link);
    link.click();
    link.remove();
    // 押した直後に外すと、ダウンロードが始まる前に URL が消えることがある。
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  }, [api, boardName]);

  const fileInput = useRef<HTMLInputElement | null>(null);

  /**
   * `.excalidraw` ファイルをキャンバスに取り込む。
   *
   * **サーバーには何も送らない。** 載せるだけで、確定させるのは人間の保存操作
   * だけ（中核思想 3）。取り込んだシーンの検証・版の照合・大きさの上限は、
   * その保存の経路のまま効く。
   *
   * **引いた解釈は捨てない。** これはキャンバスの編集であって保存ではない。
   * 捨てるのは保存したときだけ。取り込んだ時点で未保存になるので、次の絵解きが
   * 保存を挟み、そこで入力が変わった絵のものを捨てる（ADR 0077 / 0123）。
   */
  const importScene = useCallback(
    async (file: File) => {
      if (!api) return;

      // **排他は入口で取る。** `disabled` は表示の約束でしかないので、
      // 直接呼ばれても保存・作成と並走しないことはここで決める
      // （`.claude/rules/async-ui.md`）。取れなければ何もしない。
      await exclusive.run("importing", async () => {
        let imported: ImportedScene;
        try {
          // **読んでから訊く**（`useBoardNavigation` の `open` と同じ形、
          // ADR 0021）。訊いてから読むと、読んでいるあいだの描き足しを確認なしで
          // 捨てる。読めなかったときに捨ててよいかを訊いてしまうことも無くなる。
          imported = await readSceneFile(file, api);
        } catch (e) {
          // 読めなかった。**キャンバスには触らない。** 例外の中身は画面に
          // 出さず console に残す（`web/CLAUDE.md`）。
          log.error("シーンファイルを読み込めませんでした", e);
          onError(sceneFileUnreadableFailure());
          return;
        }

        // **ここから先に待ちは無い。** 挟むと、待っているあいだの描き足しを
        // 確認なしで捨てる。
        //
        // **作成済みの絵があれば、未保存でなくても訊く**（#508）。取り込んだ絵は
        // 未作成から始まるので、同じボードの書き出しを戻して作り直すと、消せない
        // draft issue が重複する（ADR 0009）。どのボードのファイルかを ID で
        // 見分けて訊き分けはしない。どこから来たかは証明できない（ADR 0045）。
        const message = importConfirmMessage(
          isDirty(),
          createdCount(latestAnnotations.current),
        );
        if (message !== null && !window.confirm(message)) {
          return;
        }

        // 同じボードへ戻したファイルでも、以前の sync_runs / sync_items を
        // 引き継がないよう、注釈とそれを指す要素を一緒に新しい ID へ移す。
        imported = remapImportedAnnotationIds(imported);
        // addFiles は同じ ID のデータを上書きしない。別の画像がすでに同じ ID を
        // 使っていたら、取り込む画像とそれを指す要素を一緒に新しい ID へ移す。
        imported = remapImportedFileIds(imported, api.getFiles());
        updateElements(
          imported.elements,
          imported.viewBackgroundColor === undefined
            ? undefined
            : { viewBackgroundColor: imported.viewBackgroundColor },
        );
        // 貼ってあった画像。**入れ忘れると画像の要素だけが空白で置かれる。**
        api.addFiles(Object.values(imported.files) as never);

        // 取り込んだ絵が画面の外にあると、押しても何も起きていないように見える
        // （ADR 0040 で図のドラフトに対して決めたのと同じ形）。空のシーンには
        // 寄せる先が無い。
        if (imported.elements.length > 0) {
          api.scrollToContent(imported.elements as never, { fitToContent: true });
        }
      });
    },
    [api, exclusive, isDirty, onError, updateElements],
  );

  return useMemo(
    () => ({ fileInput, exportScene, importScene }),
    [exportScene, importScene],
  );
}
