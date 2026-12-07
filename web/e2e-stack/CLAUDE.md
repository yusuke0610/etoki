# web/e2e-stack/ の規約

通しの E2E を書くときの約束。画面の約束を固めるモックの E2E は
`web/e2e/CLAUDE.md` にある。

上の階層の `web/CLAUDE.md` も一緒に読み込まれる。
そこにある約束はここに書かない。パスはリポジトリルートからで書く。

## 通しの E2E（ADR 0097）

`web/e2e-stack/` に置き、`make test-e2e-stack` で回す（設定は
`web/playwright.stack.config.ts`）。**相手は実物の etoki と偽の GitHub / LLM**
（`scripts/fake-stack.sh` が一時の DB で立てる）で、CI でも PR ごとに回る。

- **見るのは画面とサーバーが本物どうしで往復できるかだけ。** 画面の約束はモックの
  E2E（`web/e2e/`）で固める。**足すのは、モックでは状態が動かないか、本物どうしで
  しか起きないものだけ**（たとえば、作成のあとに状態が「作成済み」へ動くこと）。
  本数を増やすと、ADR 0012 が避けた遅くて壊れやすいテストが増える。
- **モックを持ち込まない。** `page.route` とモックの口（`installApi` /
  `openBoardWithMock` / `fixtures`）は eslint が落とす。画面の操作は
  `web/e2e/helpers/board.ts` を使い回す。
- **`test` は `web/e2e-stack/stack.ts` から取る。** どの spec でも、配信元の外へ
  出た通信が無いことを見る土台が付いている（#114）。`@playwright/test` の `test`
  を直に使うと、その spec だけ外れる。
- **偽の GitHub の記録は 1 回の実行のあいだ spec どうしで共有される。** ボードは
  `newBoard` で自分で作り、囲みの文字に `uniqueWord` を入れ、`fakeItems` はその語で
  絞って読む。
- **注釈の frame と貼った画像は取り込み（`importBoardFile`）で入れる。** 画面の
  操作だけで両方を入れる口はここしか無い。**取り込む文字は書体を名指しする**
  （`brainstormFile`）。省くとブラウザの代わりの書体で描かれ、フォントを 1 つも
  取りに行かないので、配り方の検査が素通りする。
- 偽物に口を足すなら、アダプタとの往復テストも同時に足す
  （`.claude/rules/e2e-mocks.md`）。
