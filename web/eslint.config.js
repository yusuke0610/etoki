import path from "node:path";
import { fileURLToPath } from "node:url";

import js from "@eslint/js";
import jsxA11y from "eslint-plugin-jsx-a11y";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist", "node_modules"] },
  {
    files: ["**/*.{ts,tsx}"],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: {
      ecmaVersion: 2022,
      globals: globals.browser,
      // 型情報を使う規則（下）のために、tsconfig.json の型を渡す。lint の対象は
      // どれも tsconfig.json の include に入っている。
      parserOptions: {
        projectService: true,
        tsconfigRootDir: path.dirname(fileURLToPath(import.meta.url)),
      },
    },
    plugins: {
      "react-hooks": reactHooks,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      /*
        型情報を使う規則（#381）。**`recommendedTypeChecked` を丸ごとは入れない。**
        入れたのは、人とレビューでしか見つけられなかった形を機械で見るものだけ。

        Promise の 2 つは `.claude/rules/async-ui.md` の「`void f()` で呼ぶ非同期は、
        `f` 自身が失敗状態を更新する」を支える。付け忘れた `void` と、Promise を
        返す関数を `() => void` の口に渡す形は、どちらも失敗が誰にも受け取られずに
        消える。**`void` は「失敗は `f` の中で見せている」という宣言**なので、
        付けるなら `f` がそうなっていることを確かめてから付ける。
      */
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/await-thenable": "error",
      // 型が既に言っていることを `as` で言い直さない。言い直しは型が変わった
      // ときに古いまま残り、本当に必要な `as` が埋もれる。
      "@typescript-eslint/no-unnecessary-type-assertion": "error",
      // 契約に値が増えたとき、分岐の書き漏れを tsc の前にここで見つける。
      "@typescript-eslint/switch-exhaustiveness-check": "error",
    },
  },
  /*
    形の規約はここで見る（ADR 0039）。**判断の規約は見られない**ので、そちらは
    e2e/a11y.spec.ts が持つ。

    recommended ではなく strict を採るのは、差が「recommended が既定で緩めて
    いるオプション」だけで、入れた時点の指摘が 1 件しか増えないため。緩い側を
    既定にすると、緩めてあること自体が誰にも見えないまま効き続ける。
  */
  {
    files: ["**/*.tsx"],
    ...jsxA11y.flatConfigs.strict,
  },
  /*
    JSX の地の文を、文の途中の全角文字どうしのあいだで折り返さない（#454）。JSX は
    行をまたぐ地の文の改行を空白 1 つにするので、「作られている」と「かもしれません」
    のあいだで折り返すと、描いた文の途中に空白が入る。Markdown と違い、前後が全角
    でも空白は消えない。長い文は文字列（`{"…"}`）で持つ。全角として見るのは、
    和文の記号・かな・漢字・全角形の範囲。

    **文の終わり（。！？）のあとの改行は止めない。** 入る空白は文と文のあいだで、
    文を割らない。止めるなら、文ごとに改行して並べた地の文を書き直す判断を別にする。
  */
  {
    files: ["**/*.tsx"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: String.raw`JSXText[value=/[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef](?<![\u3002\uff01\uff1f])[ \t]*\n\s*[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]/]`,
          message:
            "JSX の改行は空白になり、文の途中に入る。全角文字のあいだで折り返さず、文字列で持つ（#454）。",
        },
      ],
    },
  },
  /*
    通しの E2E（e2e-stack/、ADR 0097）と本物の LLM で測る手順（e2e-measure/、
    #505）にモックを持ち込ませない。相手は実物の
    etoki で、モックを 1 つ差すとその口だけ本物を通らずに緑になる。どこが本物で
    どこがモックかは、spec を読んでも分からない。

    画面の操作（e2e/helpers/board.ts）は使い回すが、モックを入れて開く口
    （openBoardWithMock）と、モックそのもの（api / routes / fixtures / boardData）は
    import させない。route はブラウザの文脈でも張れるので、呼び出しの側でも落とす。
  */
  {
    files: ["e2e-stack/**/*.ts", "e2e-measure/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "**/e2e/helpers/api",
                "**/e2e/helpers/routes/*",
                "**/e2e/helpers/fixtures",
                "**/e2e/helpers/boardData",
              ],
              message: "通しの E2E はモックを使わない（ADR 0097）。",
            },
            {
              group: ["**/e2e/helpers/board"],
              importNames: ["openBoardWithMock"],
              message:
                "通しの E2E はモックを使わない。ボードは newBoard で作る（ADR 0097）。",
            },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.property.name=/^(route|routeFromHAR|routeWebSocket)$/]",
          message: "通しの E2E はモックを使わない（ADR 0097）。",
        },
      ],
    },
  },
);
