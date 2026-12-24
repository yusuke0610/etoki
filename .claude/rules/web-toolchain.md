---
paths:
  - "web/package.json"
  - "web/bun.lock"
  - "web/vite.config.ts"
  - "web/tsconfig*.json"
  - "web/eslint.config.js"
  - "web/build/**"
  - "web/src/test-setup.ts"
  - "web/src/excalidraw/assumptions.test.ts"
  # 固定をやめるなら ignore も外す、の相手側。
  - ".github/dependabot.yml"
---

# web/ のツールチェーン

触る前に理由を把握しておくべき設定。消すと壊れる。**理由は設定の隣のコメントが
正本で、ここには「どこにあるか」と「壊れたらどこで分かるか」だけを置く**
（`.claude/rules/toolchain.md` と同じ形）。コメントを書けない `package.json` の
固定だけは、ここに理由を書く。

- **`web/vite.config.ts`** — `excalidrawFontAssets`（キャンバスのフォントを自前の
  配信元から配る）、test セクション（`alias` / `inline` / `include`）。外したら
  気づけるのはフォントが `web/e2e/assets.spec.ts`、test セクションが vitest の
  起動。**フォントの配り先の定数をアプリ側に書き写さない。**
- **`web/src/test-setup.ts`** — canvas と `FontFace` のスタブ。**要るのは読み
  込めることだけで、測った文字幅は本物ではない。**
- **`web/tsconfig.json`** — `include` の `e2e` / `e2e-stack`（モックと通しの
  E2E を契約の生成型で検査する、ADR 0012）と `allowImportingTsExtensions`
  （`web/build/` を拡張子つきで import する）。
- **`web/build/thirdPartyNotices.ts`** — 同梱したもののライセンスの表示を
  書き出す（ADR 0070）。**印の無い表示があるとビルドが落ちる**ので、落ちたら
  メッセージが指すファイルを直す。**表示がまったく無いファイルには気づけない。**
  **ソースに第三者のものを写したら、そのファイルの先頭に表示をブロック
  コメントで置き、`/*!` で始めるか `@license` を含める**（説明の
  コメントとは分ける）。
- **`web/build/precompress.ts`** — 成果物の隣に gzip の写し（`.gz`）を置き、
  `internal/httpapi/webui.go` が選んで返す（ADR 0032 の追記）。**名前か置き場所が
  片方だけ変わっても、縮まずに配られるだけで画面は動く。** 気づけるのは
  `web/e2e-stack/assets.spec.ts` だけ。
- **`web/src/excalidraw/assumptions.test.ts`** — `customData` が serialize と
  restore を越えて残るという、注釈設計の前提そのもの。落ちたら設計を見直す合図。

- `eslint-plugin-jsx-a11y` の peer にこのリポジトリの eslint のメジャーが
  入っていない。**flat config では動いている**が、eslint を上げたときに
  落ちうるのはここ。

## Excalidraw を上げたら

props で消せない UI に外から手を入れている箇所と、ライブラリの値の写しがある。
**上げると黙って戻りうる**ので、落ちたらここを疑う。

- フォントの家族が変わったら `web/build/fontNotices.ts` を直す。
- 置き方の境目は Excalidraw の写し。`web/e2e/layout.spec.ts` の「置き方と
  Excalidraw の判定が揃っている」で確かめる（`.claude/rules/styling-layout.md`）。
- 自前の mermaid の入口を閉じている（ADR 0067）。落ちるのは
  `web/e2e/excalidrawMermaid.spec.ts` と `src/excalidraw/excalidrawMermaid.test.ts`。
- メニューの入口（≡）の名前は `useMenuTriggerName` が付けている（#299）。
  **メニューを開く spec がまとめて落ちたら**、まずここ。

## `package.json` で固定しているもの

- **`typescript` は 6 系のまま。** typescript-eslint が TS 7 の API をまだ読めず、
  上げると eslint が規則を 1 つも見ないまま起動で落ちる。**外部が追いつけば
  消える固定。** 読めるようになったら、ここと `ignore` の両方を外す。
- **`@playwright/test` は exact 指定。** devShell が渡す
  `playwright-driver.browsers`（nixpkgs 側）と揃っていないと、要求される
  リビジョンのブラウザが見つからず E2E が起動しない。`nix flake update` で
  `playwright-driver` が動いたら `web/package.json` も同じ値に上げる。

ここで固定しているものは `.github/dependabot.yml` の `ignore` にも入っている
（ADR 0035）。
**固定をやめるならそちらも外す。** 残っていると、上げたつもりで上がらない。
