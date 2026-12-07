# web/src/api/ の規約

契約の型と呼び出しの約束。

## 契約の型

- **`web/src/api/types.ts` の名前を import する。** `components["schemas"][...]`
  を直書きしない。**独自の別名を付けない。** 名前が食い違うと、契約を直したときに
  追随先を機械的に辿れなくなる。
- `web/src/api/generated.ts` は生成物。手で編集しない（ルートの `CLAUDE.md`
  「HTTP 契約は OpenAPI が正本」）。生成器の扱いは `api/CLAUDE.md`。
