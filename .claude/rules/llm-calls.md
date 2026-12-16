---
paths:
  # LLM を叩く側（usecase）、その結果を検査する側（domain）、アダプタ。
  - "internal/usecase/**"
  - "internal/domain/**"
  - "internal/adapter/llm/**"
  - "port/**"
---

# LLM の呼び出しと解釈の結果

- **LLM の呼び出しの失敗は打ち手で分ける**（ADR 0087）。アダプタが
  `port.ErrLLMTruncated` / `ErrLLMRefused` / `ErrLLMOverloaded` を名乗り、
  ユースケース層が自分の sentinel に写す。**写すのは `llmCallError` の 1 箇所で、
  LLM を叩く経路はどれもそこを通す。** port の sentinel は `%v` で文言だけ残し、
  入れ子にしない。名乗らない失敗は `ErrLLMUnavailable`（元のエラーは `%w`）。
  **どれも再送しない。**
  - **時間切れ（`ErrLLMTimedOut`）は port を通らない**（ADR 0127）。上限を掛けた
    ユースケース層が `ctx` の原因で見分ける。**繋がったあとで切れた接続は
    `port.ErrLLMOverloaded` を名乗る。** port に sentinel を足さない。繋がらない
    失敗とこちらが切った失敗は名乗らない。
- **対応づけをルールベースで推測しない**（ADR 0026）。タイトル一致で寄せない。
  前回ぶんを LLM に見せて解釈させ、決めるのは開発者。**LLM に見せるのは `p1` の
  ような短い ref で、node ID は復唱させない。** 解決は `domain.ParseInterpretation`
  の 1 箇所に閉じる。
- **解釈結果の制約は `domain.Rules` に宣言する**（ADR 0029）。検査を足すなら表にも
  足す。**GitHub が課している制約も宣言する**（title / body の長さ、#113）。宣言
  しないと、消せない draft issue で初めて分かる。**etoki が切り詰めない。弾く。**
  **プロンプトの制約一覧は `domain.InterpretationConstraints()` が組み立てるので、
  書き写さない。user 側のメッセージで言い直すのも写し。** `ValidationError` は
  `newValidationError` で作り、どの制約かを名乗る。ずれは
  `TestRules_MatchValidation` が落とす。
- **「作るものは無い」（`items: []`）は解釈の答えとして受け取る**（ADR 0103）。
  `Validate` は空を通す。**空の作成依頼を弾くのは `CreationService` で、GitHub に
  問い合わせる前。** キーが無い・`null` は書き忘れとして呼び直す。
