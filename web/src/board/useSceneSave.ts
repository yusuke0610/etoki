import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

import { ApiError, boardsApi } from "../api/boards";
import {
  describeFailure,
  SAVE_MESSAGES,
  saveUnansweredFailure,
  type Failure,
} from "../api/errorMessage";
import { sceneSignature } from "../excalidraw/dirty";
import { filesToSave, saveBatches } from "../excalidraw/files";
import { savedSceneJSON } from "../excalidraw/transfer";
import type { NotifyOptions } from "../notification/types";
import type { Exclusion } from "./exclusion";

/** 保存の失敗の通知。続けて失敗しても 1 件に畳み、保存できたら下げる。 */
export const SAVE_FAILED = "save-failed";

/**
 * キャンバスが持っている画像の全部。**もう参照していないものも入る**（Excalidraw は
 * 元に戻すために実体を残す）。読み直しで返ってくる見込みに使う。外した画像も、
 * サーバーはまだ持っていることがある。
 */
function allFiles(api: ExcalidrawImperativeAPI): Record<string, string> {
  const files = (api.getFiles() ?? {}) as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(files).map(([id, file]) => [id, JSON.stringify(file)]),
  );
}

/**
 * 同じ版か。**文字列では比べない。** 保存の応答はサーバーの時間帯、読み直しは UTC で
 * 書かれ、同じ版でも文字列が違う。
 */
function sameVersion(a: string, b: string): boolean {
  return a === b || Date.parse(a) === Date.parse(b);
}

/**
 * 応答を失い、書けたかどうかが分からない失敗か（ADR 0146）。
 *
 * 応答が届かなかった（期限切れ・通信の失敗）か、etoki の手前が 502〜504 を返した。
 * 後ろの 3 つを etoki が保存に返すことは無く、断った裏で書き終えていることがある。
 */
function isUnanswered(e: unknown): boolean {
  return !(e instanceof ApiError) || (e.status >= 502 && e.status <= 504);
}

type Options = {
  api: ExcalidrawImperativeAPI | null;
  boardId: string;
  /**
   * 保存の基準にする版。「サーバーが持っているシーンはどれか」（ADR 0020）。
   *
   * 作成先の変更などでボードを取り直したら差し替わる。据え置くと、自分の
   * 操作でずれた版のせいで以後の保存が必ず衝突する。
   */
  updatedAt: string;
  /**
   * 開いた時点でサーバーが持っていた画像の ID（`BoardWithFiles.files` のキー）。
   *
   * 保存はこれに無い画像だけを送る（ADR 0074）。**開き直すまで読み直さない。**
   * 以後は保存の応答（`fileIds`）で差し替える。
   */
  fileIds: readonly string[];
  /**
   * 開いた時点で、保存済みシーンが上限を超えているとサーバーが判定していたか
   * （ADR 0048、issue #103）。
   */
  sceneOverLimit: boolean;
  exclusive: Exclusion;
  /** いまキャンバスに出ている背景色。署名に入れる（ADR 0045）。 */
  currentBackground: () => string | undefined;
  /**
   * 保存してよいかを訊く。false なら送らない（#432）。何を訊くかは `BoardPage` が
   * 決める（保存が捨てるものの一覧と同じ場所、`onSaved`）。
   *
   * **保存の入口はここ 1 つ。** 押した保存も、通知の「再試行」も、絵解きの前の
   * 保存も `save` を通る。呼ぶ側で包むと、包みを通らない経路（再試行）から
   * 確認なしで保存される（#485 の full review）。
   */
  confirm: () => boolean;
  /** 送った署名を新しい基準にする（`useDirtyScene`）。 */
  markSaved: (signature: string) => void;
  /** 途中の回で止まったとき、保存済みの基準を捨てる（`useDirtyScene`）。 */
  markPartlySaved: () => void;
  /**
   * 保存が済んだあとに、保存済みシーンを前提にしていたものを捨てる。`complete` は
   * 全部の回が通ったか（ADR 0120）。
   *
   * **何を捨てるかの一覧は `BoardPage` の 1 箇所にある。** ここに書き写すと、
   * 捨てるものを足した日に無効にし忘れる場所が増える（#146）。
   */
  onSaved: (complete: boolean) => Promise<void>;
  onError: (failure: Failure, options?: Pick<NotifyOptions, "action" | "key">) => void;
  /** 前の保存の失敗の通知を下げる（ADR 0058）。 */
  dismiss: (key: string) => void;
};

export type SceneSave = {
  /** 別のタブか端末で先に保存されていて、こちらの保存を拒まれた状態（ADR 0020）。 */
  conflicted: boolean;
  /**
   * 保存済みシーンが上限を超えていて、このままでは保存し直せない状態。
   *
   * **保存が成功したら手元で false に倒す。** 保存が成功した = サーバーの
   * 上限を満たした、という事実からそう言える。上限の数値をフロントが持って
   * いなくても、判定結果だけを追随させられる（ADR 0038 は数値の複製を禁じて
   * いるのであって、この推論を禁じてはいない）。
   */
  overLimit: boolean;
  /**
   * 保存する。**書けたときだけ true を返す。** 押せない（排他に弾かれた）・確認で
   * 断られた・衝突・失敗はどれも false。保存の続きに何かを始める呼び出し側（「絵解き」、#247）が、
   * 書けていないシーンを前提に走り出さないために返す。画像を分けて送った保存
   * （ADR 0120）は、全部の回が書けたときだけ true。
   */
  save: () => Promise<boolean>;
};

/** シーンを保存する（#146 で `BoardPage` から切り出し）。 */
export function useSceneSave({
  api,
  boardId,
  updatedAt,
  fileIds,
  sceneOverLimit,
  exclusive,
  currentBackground,
  confirm,
  markSaved,
  markPartlySaved,
  onSaved,
  onError,
  dismiss,
}: Options): SceneSave {
  /**
   * 衝突したときに基準だった版。衝突していなければ null。
   *
   * **真偽値では持たない。** ボードを取り直したら知らせを下ろす必要があるが、
   * それを effect の中の `setState(false)` で行うと、余計な再描画を 1 回挟む
   * （`react-hooks/set-state-in-effect`）。どの版に対する衝突かを持てば、
   * 版が変わった時点で自動的に一致しなくなる。
   */
  const [conflictedFor, setConflictedFor] = useState<string | null>(null);
  const conflicted = conflictedFor !== null && conflictedFor === updatedAt;

  const [overLimit, setOverLimit] = useState(sceneOverLimit);

  // 署名が「何を描いたか」を持つのに対して、こちらは「何の上に描いたか」。
  const baseUpdatedAt = useRef(updatedAt);

  // サーバーが持っている画像（ADR 0074）。**サーバーが返したものだけで決める。**
  // 送ったものから手元で導くと、何が残って何が消えるかの規則が 2 箇所になる。
  // 衝突や失敗した回では動かさない。書けていないので、サーバーの持ち物も変わって
  // いない。分けて送った保存（ADR 0120）が途中で止まったら、書けた回の応答までが
  // 入る。
  const heldFileIds = useRef<ReadonlySet<string>>(new Set(fileIds));

  // 応答を失った保存で送ったシーン（ADR 0146）。書けたかどうかが分からないあいだ
  // だけ持ち、次の保存がまず確かめる。
  const unanswered = useRef<string | null>(null);

  // 渡された版が変わったら基準も差し替える。改名と作成先の表示名の取り直しは
  // 版を動かさず、`useBoardNavigation` が手元の版を持ち越すので（ADR 0092）、
  // ここに来るのはボードを読み直したときだけ。**応答の版をそのまま渡さない
  // こと。** 読み込んでいない相手の保存まで基準に入り、次の保存がそれを黙って
  // 上書きする。
  useEffect(() => {
    baseUpdatedAt.current = updatedAt;
    unanswered.current = null;
  }, [updatedAt]);

  // 通知の「再試行」から呼ぶ保存。**押された時点の save を呼ぶ。** 通知は失敗した
  // 時点で作られるので、そのときの save を閉じ込めると、あとで api が変わった
  // あとでも古いものを呼ぶ。
  const saveRef = useRef<() => Promise<boolean>>(async () => false);

  const save = useCallback(async (): Promise<boolean> => {
    if (!api) return false;
    let written = false;

    // disabled は表示の約束。取り込みや作成の最中に直接呼ばれても保存しないよう、
    // 永続化の入口でも同じ排他を確かめる（表は `exclusion.ts`）。
    const ran = await exclusive.run("saving", async () => {
      // **排他を取ってから訊く。** 弾かれて保存しないなら失うものも無く、訊いて
      // おいて何もしないと、承諾した人には保存したように読める。**訊いてから送る
      // までに待ちを挟まない**（押した時点の状態について訊く）。
      if (!confirm()) return;
      // 1 回でも書けたか。書けたら、サーバーの保存済みシーンはもう変わっている。
      let wrote = false;
      // 書けたかどうかが分からないまま終わったか（ADR 0146）。
      let uncertain = false;
      try {
        const elements = api.getSceneElements();
        // 画像は抜いて、サーバーがまだ持っていないものだけを添える（ADR 0074）。
        // 図形を動かしただけの保存で画像を送り直さない。**添える画像は何回かの
        // リクエストに分ける**（ADR 0120）。1 回の要求を、載せた先の基盤の上限の
        // 内側に収めやすくする。
        const scene = savedSceneJSON(api);
        // 応答を失った保存があれば、サーバーが持っている画像も分からない。押した
        // 時点の画像を全部控えておき、確かめてから要るものだけに絞る。
        const lost = unanswered.current;
        const files = filesToSave(api, lost === null ? heldFileIds.current : new Set());
        // 送った内容そのものを新しい基準にする。保存の待ち時間に編集されていたら
        // 未保存のまま残す必要があるので、`markSaved` が比べ直す。
        // **背景色も `scene` に載っている**ので、基準にも同じものを含める。
        const sent = sceneSignature(elements, currentBackground());

        // 応答を失った保存が書けていたかを、サーバーのシーンで確かめる（ADR 0146）。
        // **書けていたときだけ、読んだ版を基準にする。** 中身を見ずに進めると、
        // 読み込んでいない相手の保存を黙って上書きする（ADR 0092）。送ったシーンと
        // 違えば基準はそのままにし、書けていないのか、別のタブか端末が保存したのかは
        // サーバーの照合に任せる。
        //
        // **書けたと数えるのは、版も進んでいるとき。** 描き足さずに保存し直した
        // ものは、書けていなくてもシーンが同じになる。書けたことにすると、このあと
        // 失敗したときに、書いていない保存のために解釈を捨てる。
        if (lost !== null) {
          const board = await boardsApi.get(boardId, { scene, files: allFiles(api) });
          if (board.scene === lost) {
            wrote = !sameVersion(board.updatedAt, baseUpdatedAt.current);
            baseUpdatedAt.current = board.updatedAt;
            heldFileIds.current = new Set(Object.keys(board.files ?? {}));
          }
        }
        const batches = saveBatches(
          Object.fromEntries(
            Object.entries(files).filter(([id]) => !heldFileIds.current.has(id)),
          ),
        );

        // 毎回、押した時点の同じシーンに次の画像を添える。版と持っている画像は
        // 回ごとの応答で進める。途中で止まっても、書けた回までの把握は正しい。
        for (const batch of batches) {
          // 応答が届くまでは、書けたかどうかが分からない。
          unanswered.current = scene;
          const saved = await boardsApi
            .saveScene(boardId, scene, batch, baseUpdatedAt.current)
            .catch((e: unknown) => {
              // サーバーが断ったと答えたなら、その回は書けていない。
              if (!isUnanswered(e)) unanswered.current = null;
              throw e;
            });
          unanswered.current = null;
          // 返った版が次の基準。捨てると次の回と次の保存が必ず衝突する。
          baseUpdatedAt.current = saved.updatedAt;
          // 返った画像が次に送らなくてよいもの。捨てると毎回送り直す。
          heldFileIds.current = new Set(saved.fileIds);
          wrote = true;
        }
        setConflictedFor(null);
        // 前の保存の失敗はもう当てはまらない。残すと、保存できているのに
        // 「保存できませんでした」が読める。
        dismiss(SAVE_FAILED);
        // 保存が成功した = いまのシーンはサーバーの上限を満たしている。
        setOverLimit(false);
        // **全部の回が通ってから。** 途中で止まったら、送れていない画像があるので
        // 未保存のまま残す。閉じさせると、その画像が失われる。
        markSaved(sent);
        written = true;
      } catch (e) {
        // 応答を失った。**「保存できませんでした」とは言わない。** 書けているかも
        // しれない。送る前の確かめに失敗したときも、分からないままなのは同じ。
        // 1 度も送らずに手元で落ちたものは含めない（`unanswered` が立っていない）。
        if (unanswered.current !== null && isUnanswered(e)) {
          uncertain = true;
          onError(saveUnansweredFailure(e), {
            key: SAVE_FAILED,
            action: { label: "再試行", run: () => void saveRef.current() },
          });
          return;
        }
        // 409 は「保存に失敗した」ではなく「別のタブか端末で先に保存された」という
        // 状態。こちらの編集は未保存のまま残す。捨てて読み直すと、消えるのは相手
        // ではなくこちらの作業になる（ADR 0020）。
        if (e instanceof ApiError && e.code === "scene_conflict") {
          setConflictedFor(updatedAt);
          return;
        }
        // 失敗したら同じ保存をその場から押し直せるようにする。**押し直して解けない
        // ものには出さない。** 409 は上で帯に回してあり、413 は描いたものを減らす
        // まで何度押しても同じ答えが返る。etoki の手前が断った 413
        // （`request_too_large`、ADR 0120）も同じ。key を揃えて、失敗が続いても
        // 同じ 1 件を差し替えるだけにする。
        const retryable = !(
          e instanceof ApiError &&
          (e.code === "scene_too_large" || e.code === "request_too_large")
        );
        onError(describeFailure("保存できませんでした", e, SAVE_MESSAGES), {
          key: SAVE_FAILED,
          action: retryable
            ? { label: "再試行", run: () => void saveRef.current() }
            : undefined,
        });
      } finally {
        // 途中の回で止まったら、未保存に残すだけでなく保存済みの基準も捨てる。
        // サーバーのシーンはもう前の基準ではないので、前の状態に戻す編集で
        // 「保存済み」に読ませない。送った内容を基準にもしない（送れていない
        // 画像まで保存済みになる）。**書けたか分からないときも同じ。** 書けていれば
        // サーバーのシーンは変わっている。
        if ((wrote || uncertain) && !written) markPartlySaved();
        // 書けた回があれば、保存済みシーンを前提にしていたものを捨てる。**途中で
        // 止まっても捨てる。** サーバーのシーンはもう押した時点のものに変わって
        // いて、引いた解釈は当たらない。
        if (wrote) await onSaved(written);
      }
    });
    return ran && written;
  }, [
    api,
    boardId,
    confirm,
    currentBackground,
    dismiss,
    exclusive,
    markPartlySaved,
    markSaved,
    onError,
    onSaved,
    updatedAt,
  ]);

  useEffect(() => {
    saveRef.current = save;
  }, [save]);

  return useMemo(() => ({ conflicted, overLimit, save }), [conflicted, overLimit, save]);
}
