# CLAUDE.md

このリポジトリで作業するセッション向けのプロジェクト規約。各セッションが規約を調べ直さなくて済むよう、ここに集約する。

## プロジェクトの位置づけ

- 挙動確認・検証目的で作成している bitbank Private REST API モック（パッケージ名もリポジトリ名も `bitbank-lab-mock`）。
- **bitbank 公式のテスト環境ではない。** 公開ドキュメントに準拠した近似で、動作保証はしない。bitbank バグバウンティプログラムの対象範囲外。
- 実 API との差分は [`docs/fidelity.md`](docs/fidelity.md) に従う。**挙動の根拠は実装より先にこれを読む。**
- 使い方の手引きは [`docs/operations.md`](docs/operations.md)（起動・認証・状態ファイル）、[`docs/control.md`](docs/control.md)（`/_control/`）、[`docs/private-stream.md`](docs/private-stream.md)。[`README.md`](README.md) は入口で、細部は書かない。挙動の細かい規則は `docs/fidelity.md` に、手順はこの 3 つに書く。
- 外から見た挙動の要約は [`docs/spec.md`](docs/spec.md)（仕様書）。要約なので、挙動を変えたら `docs/fidelity.md` と合わせてこちらも直す。簡潔に保ち、細かい規則は書き加えずに `docs/fidelity.md` に書く。

## コマンド

| コマンド | 実行内容 |
| --- | --- |
| `npm test` | `vitest run`（カバレッジは測らない。手元で素早く繰り返す用）。`examples/scenario-basic.sh` を実プロセスのサーバへ流すテストがあるので、`bash` と `curl` が要る |
| `npm run coverage` | `vitest run --coverage`。閾値は `vitest.config.ts` にあり、下回ると終了コード 1。`src/index.ts` は計測から外す（`tests/index.test.ts` が子プロセスで検証するので v8 が追えず 0% と出るため） |
| `npm run typecheck` | `tsc --noEmit`（`src/**/*` と `tests/**/*` と `vitest.config.ts`） |
| `npm run lint` | `biome ci . --error-on-warnings`。整形・lint・import の並びを見る。警告もエラー扱いなので、Biome が警告を 1 つでも出せば失敗する |
| `npm run format` | `biome check . --write`。整形と安全な自動修正を適用する。`lint` が失敗したら、まずこれを実行する |
| `npm run dev` | `tsx src/index.ts`。listen は control 有効時 `127.0.0.1:14000`、無効時 `0.0.0.0:14000`。ポートは `BITBANK_MOCK_PORT` か `serve --port`（`--port` 単独は `unknown command` で起動しない） |

`/_control/` を使うなら `BITBANK_MOCK_CONTROL=1`。環境変数の一覧は [`README.md`](README.md) の「環境変数」節。

整形と lint は Biome（`biome.json`）で行う。手で整えず、`npm run format` を実行する。字下げはスペース 2、行幅 100、クォートは二重、import は Biome が並べ替える。

ルールは `recommended` のまま 1 つだけ狭めている: `style/noNonNullAssertion` は `src/**` だけで有効（`biome.json` の `overrides` が `tests/**` で無効にする）。src の `!` は実行時の `undefined` を隠すが、テストの `orders[0]!` は外すと `toBeDefined()` と絞り込みの 2 行に増えるだけで、外れていれば TypeError で落ちる。意図して使う制御文字の正規表現などは、行の直前に `// biome-ignore lint/<ルール>: <理由>` を書いて個別に抑える。

## 必須の規約

- **`docs/fidelity.md` には改訂の経緯も、作業の進め方（誰に確認するか、優先度、検討中の案）も書かない。** 公開リポジトリの文書なので、現在の挙動と実 API との差だけを書く。`docs/spec.md` と手引きも同じ。
- `docs/fidelity.md` の対応表の節は、本文（モックの挙動）と 4 つのラベル（根拠／実 API との差異／推測／利用側への影響）で書く。推測で決めた部分は「推測」の直下に、実 API の挙動が分かっていない点を「未確認: …か」、実 API に対応するものが無いか意図して簡略化した点を「モック独自: …」として挙げる。API ドキュメントを根拠にするときは、フィールド表・応答例・注記を英語版と日本語版の両方で見比べ、食い違うときは食い違いを書く。節の数のように項目を追加するたびに変わる数は書かない。形は `tests/docs.test.ts` が検査する。
- **API ドキュメント（bitbank が公開している API ドキュメント）に書かれていない挙動を追加・変更したら、実装と同じ PR で `docs/fidelity.md` も直す。** PR テンプレートのチェックリスト項目でもある。
- **`npm run lint` と `npm run typecheck` と `npm run coverage` を green にしてから PR を出す。** カバレッジの閾値は下げない前提で運用している。下げるときは理由を PR に書く。
- PR では `ci.yml` が Node 24 で `npm ci` → lint → typecheck → coverage を実行する（`npm test` ではなく `npm run coverage`。テストの失敗と閾値割れのどちらでも失敗する。`engines.node` が `>=20` なので、ローカルが 20 系でも CI は 24 で通ること）。main 宛の PR ではさらに `security.yml`（`npm audit --audit-level=high` と gitleaks）が走り、CI が green でもこちらが失敗することがある。

## コードの約束

- ESM。**相対 import は拡張子 `.ts` を明示する**（例: `import { ok } from "./envelope.ts";`）。省くと typecheck が `TS2835` で失敗する。
- `tsconfig.json` は `strict` / `noEmit` / `module` と `moduleResolution` が `NodeNext` / `target: ES2022`。
- `src/` と `tests/` はディレクトリ構成を対応させる（`src/engine/match.ts` → `tests/engine/match.test.ts`）。例外は `tests/structure.test.ts` に理由つきで書いてあり、対応が崩れるとテストが失敗する。
- **テストから外へリクエストを出さない。** `SessionStore` は `fetchCandles` を渡し忘れると実際の公開 API へリクエストを出すので、テストではスタブ（`tests/routes/helpers.ts` の `stubFetchCandles()` など）を渡すか `fillMode: "manual"` にする。忘れても `tests/network-guard.ts` が `undici` の送信を止めてそのテストを失敗させる（`fetch failed` ではなく「テストから外向きの fetch が呼ばれました」が出たらこれ）。ローカルのサーバと通信する必要があるときは `tests/server-process.ts` で起動して子プロセスから呼ぶ。
- 互換ルート（`/v1/user/...`）は `src/routes/envelope.ts` の `ok()` / `err()` を使い、共通形式で返す。成功は `{ success: 1, data }`、失敗は `{ success: 0, data: { code } }`。code は同ファイルの `ErrorCode` から選ぶ（残高不足 `60001`、注文が見つからない `50009`）。登録は `src/server/http.ts` の `buildServer()`。
- `/_control/` は bitbank API に無い実験用の API で、共通形式ではなく普通の JSON を返す。失敗は HTTP ステータス（400 / 403 / 404 / 409、状態ファイルへの書き出しに失敗した後は 503）。`BITBANK_MOCK_CONTROL=1` のときだけ登録し、手元以外（接続元・`Host`・`Origin` のどれかがループバックでない）からのリクエストには `X-Control-Token` を要求する。実装は `src/routes/control.ts`。
- 注文のデータは `src/engine/state.ts` の `OrderRecord` だけに置く（同じ情報を別の場所に重ねて置かない）。状態全体は `PaperState`（zod、`version: 4`。数量・価格・残高は 10 進の文字列で、計算は `src/engine/decimal.ts`）。
- **`SessionStore` の `_state` は `setState()` 以外から書き換えない。** private stream（`src/stream/`）は `SessionStore.onStateChange()` が渡す差し替えの前後の差からイベントを作る。`setState()` を通れば新しい処理にも通知が自動で付き、迂回すると stream に通知されない。WebSocket のエンドポイントは `GET /_stream/private`（bitbank API には無い。実 API は PubNub）で、挙動は `docs/fidelity.md` の「private stream」から始まる一連の節に従う。
- 遷移関数を通る限り `src/engine/invariants.ts` の不変量は破れない（一覧は `docs/fidelity.md` の「6 本の不変量」。移行してきた状態などの例外も同ファイル）。状態を変える変更を入れたら `tests/engine/invariants.test.ts` も確認する（fast-check のプロパティテスト）。
- コメントとドキュメントは日本語で書く。
- ドキュメントは、このモックを初めて使う人に向けて書く。簡潔に、普通の言葉で書き、太字と「」は最小限にする。内輪の言い回し（封筒、〜で断る、口、本物、倒す など）は使わず、共通形式、〜を返す、エンドポイント、実 API のように書く。
- ドキュメントで単に「ロック」と書くのは、未約定の注文が押さえる残高（API の `locked_amount`。API ドキュメントの言い方も「ロックされている量」）だけにする。二重起動を防ぐ `<状態ファイル>.lock` は必ず「ロックファイル」と書き、動作は「作る」「消す」「作り直す」のように書く。

## 作業のしかた

- **`main` へ直接 push しない。** 指定されたブランチで作業する。
- **PR は明示的に指示されたときだけ作る。**
