import { useId, useState } from "react";

import type { SyncItem } from "../../api/types";
import { ErrorNotice } from "../../app/ErrorNotice";
import { projectItemLink, type ProjectLink } from "../target/projectLink";
import { FIELDS_NOT_SET_HINT } from "./annotationLabel";
import type { ResolutionProps, ResolutionState } from "./panelShared";

/**
 * 注釈パネルの中で、複数の節から同じ形で使う部品。
 *
 * **見え方を揃えたいものだけを置く。** draft issue の本文と Project への
 * リンクは、これから作るものと作ったものの両方に出る（ADR 0023 / 0025）。
 */

/**
 * 作成した draft issue を確かめにいくリンク 1 行（ADR 0025）。
 *
 * **行ごとのリンク（`ItemLink`）とは別に、リストごとに 1 本残す**（ADR 0057）。
 * Project 全体を見にいくのは、item を 1 件見にいくのとは別の用事で、消すと
 * 作ったものの全体像への導線が無くなる。
 *
 * Project そのものに着地しないときは、そう書く。リポジトリの Projects まで
 * しか辿れないのに「Project を開く」と言うと、リンクの約束が崩れる。
 */
export function ProjectLinkLine({ link }: { link: ProjectLink | null }) {
  // 作成先が未選択のボードでは飛び先が無い。何も出さない。
  if (!link) return null;

  return (
    <p className="hint">
      <a href={link.href} target="_blank" rel="noreferrer">
        {link.exact
          ? "GitHub でこの Project を開く"
          : "GitHub でリポジトリの Projects を開く"}
      </a>
    </p>
  );
}

/**
 * 作成した draft issue 1 件を開くリンク（ADR 0057）。
 *
 * 組めない行では何も出さない。識別子を控えていなかった頃の run が該当し、
 * 更新すれば埋まる。**注記は足さない。** 行の下にリストごとのリンクが
 * 必ずあり、そこから辿れることは今日と変わらないため。
 *
 * 同じ文言のリンクが行の数だけ並ぶので、読み上げのリンク一覧で見分けられる
 * よう、アクセシブルな名前にタイトルを含める。見える文言も名前に含めておく
 * （見えている語で音声操作できるように）。
 */
export function ItemLink({
  link,
  item,
}: {
  link: ProjectLink | null;
  item: Pick<SyncItem, "itemDatabaseId" | "title">;
}) {
  const href = projectItemLink(link, item);
  if (href === null) return null;

  return (
    <>
      {" "}
      <a
        className="item-link"
        href={href}
        target="_blank"
        rel="noreferrer"
        aria-label={`「${item.title}」を GitHub で開く`}
      >
        GitHub で開く
      </a>
    </>
  );
}

/**
 * draft issue の本文。既定は畳んでおく。
 *
 * これから作るものと、前回作ったものの両方で使う。同じものを見ているので
 * 見え方を変えない。
 *
 * **markdown として整形しない。** GitHub に送るのはこの生テキストそのもの
 * なので、整形して見せると「確認したもの」と「作られるもの」がずれる。
 */
export function ItemBody({ body }: { body: string }) {
  // 契約上は必須の string なので undefined にはならない。空文字だけを見る。
  if (body === "") {
    return <p className="hint">本文なし</p>;
  }

  return (
    <details className="item-body">
      <summary>本文</summary>
      <pre>{body}</pre>
    </details>
  );
}

/**
 * 種別と親を設定できていない項目の印と案内（ADR 0139）。「GitHub にある」の
 * 項目に添える。詳細とキャンバスから消えた絵の節の両方が使う。
 *
 * **記録していない項目（`fieldsSet` の省略）には出さない。** どちらとも
 * 言えないものに印を付けると、打ち手の無い警告が積み上がる。
 */
export function FieldsNotSetHint({ item }: { item: SyncItem }) {
  if (item.fieldsSet !== false) {
    return null;
  }
  return <p className="hint annotation-warning">{FIELDS_NOT_SET_HINT}</p>;
}

/**
 * GitHub に届いたか分からない書き込み（ADR 0056）。
 *
 * **「失敗した」とは書かない。** GitHub が受理したあとで応答だけを失った場合も、
 * 受理せずに返した場合も、etoki からは区別できない。分からないことを分からない
 * と出して、確かめるのは開発者に任せる（中核思想 3）。
 *
 * **押し直しの導線は置かない。** 受理されていた場合、もう一度送ると消せない
 * draft issue が重複する。出口は GitHub を見ること 1 つだけなので、リンクを
 * 添える。
 *
 * **見た結果は記録できる**（ADR 0126）。`resolution` を渡したときだけ、指せる行
 * （`recordId` がある）に「あった / 無かった」を出す。作成の応答（`CreationResult`）
 * には渡さない。そちらの行は記録の ID を持たず、同じ行が注釈の詳細にも出る。
 */
export function UnconfirmedItems({
  items,
  link,
  annotationId,
  resolution,
}: {
  items: SyncItem[];
  link: ProjectLink | null;
  /** 記録する先の注釈。`resolution` と一緒に渡す。 */
  annotationId?: string;
  resolution?: ResolutionProps;
}) {
  // 記録できた行は、取り直しが終わったら外す。取り直しが失敗しても外す
  // （`useUnconfirmedResolution`）。
  const open = items.filter(
    (it) => !(it.recordId && resolution?.states[it.recordId]?.status === "done"),
  );
  if (open.length === 0) return null;

  return (
    <div className="unconfirmed-items">
      {/*
        文は文字列で持つ。JSX の地の文で折り返すと、改行が空白になって文の途中に
        入る（#454、`web/eslint.config.js`）。
      */}
      <p className="hint">
        {`${open.length} 件は、GitHub に届いたか確認できていません。作られているかもしれません。`}
        <strong>もう一度作る前に GitHub を見てください。</strong>
      </p>
      {/*
        `plain-list` にしない。あれに当たる一覧のボタンの規則（`target.css`）が
        行の中の「あった / 無かった」まで全幅の項目にする。
      */}
      <ul className="unconfirmed-list">
        {open.map((it, i) => (
          // 未確定の作成は itemId を持たないので、鍵には使えない。並びは
          // サーバーが返した順で、再描画で入れ替わらない。
          <li
            key={
              it.recordId
                ? `r${it.recordId}`
                : it.itemId === ""
                  ? `${it.localId}-${i}`
                  : it.itemId
            }
          >
            <span className="kind">{it.kind}</span> {it.title}
            <span className="badge badge-unconfirmed">確認できていません</span>
            <ItemBody body={it.body} />
            {resolution && annotationId !== undefined && it.recordId ? (
              <ResolveControls
                item={it}
                recordId={it.recordId}
                state={resolution.states[it.recordId]}
                onResolve={(r, url) =>
                  resolution.onResolve(annotationId, it.recordId ?? 0, r, url)
                }
              />
            ) : null}
          </li>
        ))}
      </ul>
      <ProjectLinkLine link={link} />
    </div>
  );
}

/**
 * 1 件ぶんの「あった / 無かった」（ADR 0126）。
 *
 * **押す前に、何が起きるかと取り消せないことを本文で言う。** 記録は etoki の中で
 * 閉じていて GitHub には何も書かないが、戻す口は無い。
 *
 * 作成と更新で問いが違う。作成は「draft issue が作られていたか」で、在ったなら
 * どれなのかを URL で教えてもらう（etoki は作った ID を知らない）。更新は相手が
 * 分かっているので「書き換わっていたか」だけを訊く。
 */
function ResolveControls({
  item,
  recordId,
  state,
  onResolve,
}: {
  item: SyncItem;
  recordId: number;
  state?: ResolutionState;
  onResolve: (resolution: "present" | "absent", itemUrl?: string) => void;
}) {
  const [url, setUrl] = useState("");
  // 詳細は開いた注釈の数だけ描いたまま隠すので、id は行ごとに分ける（ADR 0039）。
  const base = `unconfirmed-${useId()}-${recordId}`;
  const pending = state?.status === "pending";
  const creation = item.itemId === "";
  // 行ごとに名前を分ける。全行が「あった」だと読み上げで区別できない。
  // ブラウザは見えなくした要素の前に空白を挟んで名前を組む（「あった （…）」）。
  // jsdom は挟まない。
  const which = <span className="visually-hidden">{`（${item.title}）`}</span>;

  return (
    <div className="unconfirmed-resolve">
      <p className="hint" id={`${base}-what`}>
        {creation
          ? "GitHub で見つけたら、その draft issue の URL を貼って「あった」を押してください。「GitHub にある」に入り、次からは更新の相手になります。見つからなければ「無かった」で、この一覧から外れます。"
          : "GitHub で書き換わっていたら「届いていた」、前の内容のままなら「届いていなかった」を押してください。どちらでもこの一覧から外れます。"}
        <strong>
          etoki の記録を変えるだけで GitHub には何も書きません。取り消せません。
        </strong>
      </p>
      {creation && (
        <label className="unconfirmed-url">
          {"見つけた draft issue の URL"}
          {which}
          <input
            type="url"
            value={url}
            disabled={pending}
            onChange={(e) => setUrl(e.target.value)}
            aria-describedby={`${base}-what`}
          />
        </label>
      )}
      <div className="unconfirmed-actions">
        <button
          type="button"

          disabled={pending || (creation && url === "")}
          aria-describedby={
            creation && url === "" ? `${base}-needs-url ${base}-what` : `${base}-what`
          }
          onClick={() => onResolve("present", creation ? url : undefined)}
        >
          {creation ? "あった" : "届いていた"}
          {which}
        </button>
        <button
          type="button"

          disabled={pending}
          aria-describedby={`${base}-what`}
          onClick={() => onResolve("absent")}
        >
          {creation ? "無かった" : "届いていなかった"}
          {which}
        </button>
      </div>
      {creation && url === "" && (
        <p className="hint" id={`${base}-needs-url`}>
          URL を貼るまで「あった」は押せません。
        </p>
      )}
      {/*
        箱は先に描いておく。中身と一緒に出すと、読み上げが出入りを拾わない。
      */}
      <p role="status" className="hint">
        {pending ? "記録しています…" : ""}
      </p>
      {state?.status === "error" && <ErrorNotice failure={state.failure} />}
    </div>
  );
}
