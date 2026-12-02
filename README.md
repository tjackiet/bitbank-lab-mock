# bitbank-lab-mock

[![CI](https://github.com/tjackiet/bitbank-mock-api/actions/workflows/ci.yml/badge.svg)](https://github.com/tjackiet/bitbank-mock-api/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

挙動確認・検証目的で作成している、bitbank Private REST API モック。注文の状態を持つ挙動確認用であり、**bitbank 公式のテスト環境ではない**。

## はじめにお読みください

- 本ツールは**開発段階（ベータ版）**です。利用は**自己責任**でお願いします。
- ご利用の前に必ず [⚠️ 免責事項](#免責事項) をお読みください。
- 本リポジトリは **bitbank バグバウンティプログラムの対象範囲外** です。
- 公開ドキュメントに準拠した**近似**であり、動作保証はしません。実 API との差分は [`docs/fidelity.md`](docs/fidelity.md) にあります。

## できること

bitbank Private REST API と同じパスで、発注・約定・取消・注文照会・残高照会ができるモックサーバです。固定の応答を返すスタブではなく、どのエンドポイントも 1 つの状態（注文・約定・仮想残高）を共有します。発注すると残高が拘束され、約定すると約定履歴と残高に反映され、取り消すと拘束が外れます。

| できること | 概要 | 詳しくは |
| --- | --- | --- |
| 発注・取消・照会 | 現物の指値と成行の発注、単体と一括の取消、注文・未約定注文・約定履歴・残高の照会 | 下の「[実装しているエンドポイント](#実装しているエンドポイント)」 |
| 約定 | 板はなく、1 分足で判定する。bitbank の公開 API の足で自動で約定させる `market` モードと、足や約定を手動で与える `manual` モードがある | [`docs/operations.md`](docs/operations.md) |
| private stream | 注文・約定・残高の変化を WebSocket の push で受け取る（メッセージの形は実 API と同じ。配信は PubNub ではない） | [`docs/private-stream.md`](docs/private-stream.md) |
| 実験用の操作（`/_control/`） | 注文を指定して約定・拒否させる、足を与える、時計を動かす、状態を初期化する、内部の状態を読む | [`docs/control.md`](docs/control.md) |
| 障害の再現 | private stream の順序の入れ替わり・重複・欠落・切断と、REST の 429・5xx・応答不明を、狙った回数だけ起こす | [`docs/control.md`](docs/control.md) |
| 仮想時計 | 注文・約定・取消に記録する時刻を、手動で進める時計から取る | [`docs/control.md`](docs/control.md) |
| 認証ヘッダの検証 | 設定したときだけ、API ドキュメントにある 2 方式の署名を検証する（既定では検証しない） | [`docs/operations.md`](docs/operations.md) |
| 状態の保存 | 状態をファイルに書き出し、再起動後も引き継ぐ | [`docs/operations.md`](docs/operations.md) |

## できないこと

意図して実装していないものです。

- 公式のテスト環境の代わり、動作保証、全 error code の網羅
- PubNub での配信（private stream は WebSocket なので、PubNub SDK のままでは繋がりません）
- 回数を数えるレート制限（429 は `/_control/` から注入できます）
- 注文訂正（発注後に価格や数量を変えるエンドポイント）
- 認証のうち、API キーの権限（参照・取引）・IP アドレスの制限・複数のキー
- 障害の再現のうち、時間で遅らせる注入・乱数での注入・private stream の接続ごとの注入
- ダッシュボード、public REST の網羅

実装しているものについても、実 API と違う点があります（手数料が単一の料率であることなど）。差分は [`docs/fidelity.md`](docs/fidelity.md) にあります。

## 起動

Node.js 20 以上。

```bash
git clone https://github.com/tjackiet/bitbank-mock-api.git
cd bitbank-mock-api
npm ci
BITBANK_MOCK_CONTROL=1 npm run dev
```

既定では `http://127.0.0.1:14000` で待ち受けます。発注から約定、残高の変化までの一連の流れは、別の端末で次を実行すると確かめられます。

```bash
./examples/scenario-plan-a.sh
```

ポートの変え方などは [`docs/operations.md`](docs/operations.md) にあります。**本番の API キーとシークレットは、このモックに向けないでください。**

## 実装しているエンドポイント

bitbank Private REST API に対応する互換ルートは次のとおりです。本文を取る経路は `content-type: application/json` で送ってください。

| メソッド | パス | パラメータ |
| --- | --- | --- |
| `POST` | `/v1/user/spot/order` | `pair` / `amount` / `price`（任意）/ `side`（`buy` \| `sell`）/ `type`（`limit` \| `market`） |
| `GET` | `/v1/user/spot/order` | `pair` / `order_id` |
| `POST` | `/v1/user/spot/orders_info` | `pair` / `order_ids`（配列） |
| `GET` | `/v1/user/spot/active_orders` | `pair`（任意。省略で全ペア）/ `count` / `from_id` / `end_id` / `since` / `end` |
| `GET` | `/v1/user/spot/trade_history` | `pair`（任意。省略で全ペア）/ `count` / `order_id` / `since` / `end` / `order`（`asc` \| `desc`） |
| `POST` | `/v1/user/spot/cancel_order` | `pair` / `order_id` |
| `POST` | `/v1/user/spot/cancel_orders` | `pair` / `order_ids`（1 件以上 30 件以下） |
| `GET` | `/v1/user/assets` | なし |
| `GET` | `/v1/user/subscribe` | なし（ダミーの `pubnub_channel` / `pubnub_token` を返す） |

この表が示すのはパラメータの名前だけです。値の解釈、返す内容、どの入力にどの error code を返すかは [`docs/fidelity.md`](docs/fidelity.md) に書いてあります。

このほかに、private stream の `GET /_stream/private`（WebSocket）と、実験用の `/_control/` があります。どちらも bitbank API には無いエンドポイントです。

## 環境変数

| 変数 | 既定 | 説明 |
| --- | --- | --- |
| `BITBANK_MOCK_CONTROL` | 未設定（無効） | `1` のとき `/_control/` を登録する |
| `BITBANK_MOCK_FILL_MODE` | control 有効時 `manual`、無効時 `market` | 約定のモード。`market` は bitbank の公開 API の 1 分足で自動で約定させ、`manual` は `/_control/` から手動で約定させる |
| `BITBANK_MOCK_CLOCK` | `real`（実時刻） | `virtual` で仮想時計にする。control が有効で `manual` モードのときだけ使える（それ以外では起動しない） |
| `BITBANK_MOCK_HOST` | control 有効時 `127.0.0.1`、無効時 `0.0.0.0` | listen アドレス |
| `BITBANK_MOCK_PORT` | `14000` | listen ポート |
| `BITBANK_MOCK_CONTROL_TOKEN` | 未設定 | 非ループバックからの `/_control/` に必要な `X-Control-Token` |
| `BITBANK_MOCK_API_KEY` | 未設定（検証しない） | 認証ヘッダの検証に使う API キー。`BITBANK_MOCK_API_SECRET` と両方設定したときだけ検証し、片方だけなら起動しない。**本番のキーは使わない** |
| `BITBANK_MOCK_API_SECRET` | 未設定（検証しない） | 同じく API シークレット。**本番のシークレットは使わない** |
| `BITBANK_MOCK_STREAM_ASSET_KEYS` | `camel` | private stream の `asset_update` のキーの綴り。`snake` のときだけ snake_case |
| `BITBANK_MOCK_PERSIST_FAILURE` | `degrade` | 状態ファイルへの書き出しに失敗した後の挙動。`degrade` は状態を変えるリクエストをエラーにし、`ignore` はエラーにしない |
| `BITBANK_MOCK_STATE_PATH` | `~/.bitbank-mock/sessions/default/state.json` | 状態ファイルのパス |
| `BITBANK_MOCK_HOME` | `~/.bitbank-mock` | `BITBANK_MOCK_STATE_PATH` 未指定時のルート |
| `BITBANK_PUBLIC_BASE_URL` | `https://public.bitbank.cc` | 足を取りに行く公開 API のベース URL |
| `BITBANK_MOCK_URL` | `http://127.0.0.1:14000` | サーバは読まない。`examples/` のスクリプトが接続先として読む |

それぞれの詳しい挙動は [`docs/operations.md`](docs/operations.md) と [`docs/control.md`](docs/control.md) にあります。

## 文書

| 文書 | 内容 |
| --- | --- |
| [`docs/spec.md`](docs/spec.md) | 仕様書。外から見た挙動の全体を 1 つにまとめた要約 |
| [`docs/fidelity.md`](docs/fidelity.md) | 実 API との差分と、挙動の細かい規則。挙動の根拠はここに従う |
| [`docs/operations.md`](docs/operations.md) | 起動の細部、約定のモード、認証ヘッダの検証、状態ファイル、MCP を通す確認、渡すリビジョンの決め方 |
| [`docs/control.md`](docs/control.md) | `/_control/` の経路の一覧と、障害の再現・仮想時計の使い方 |
| [`docs/private-stream.md`](docs/private-stream.md) | private stream の繋ぎ方、届くメッセージ、注意点 |
| [`docs/plan-a-readiness.md`](docs/plan-a-readiness.md) | 何がどこまでできるかを、根拠つきでまとめたもの |
| [`docs/plan-lab-mock.md`](docs/plan-lab-mock.md) | 計画と設計判断。「Plan A」はここが定める計画の段階名 |

## `mock-bitbankcc` との棲み分け

| | 本リポジトリ | [`bitbankinc/mock-bitbankcc`](https://github.com/bitbankinc/mock-bitbankcc) |
| --- | --- | --- |
| 用途 | 注文状態を持つ挙動確認・検証 | SDK テスト用の静的スタブ |
| 実装 | 仮想残高・約定・永続化 | WireMock の固定レスポンス |
| 公式テスト環境か | いいえ | いいえ |

## 開発

```bash
npm test          # vitest run（カバレッジは測りません）
npm run coverage  # vitest run --coverage（閾値割れで終了コード 1）
npm run typecheck
npm run lint      # biome ci（整形・lint・import の並び。警告もエラー扱い）
npm run format    # biome check --write（整形と安全な自動修正を適用する）
```

CI は `npm run lint` → `npm run typecheck` → `npm run coverage` を実行します。規約は [`CLAUDE.md`](CLAUDE.md) にまとめてあります。

## 免責事項

構成は [bitbank-lab-cli の免責事項](https://github.com/bitbankinc/bitbank-lab-cli#免責事項) に合わせ、本モック向けに文言を置いています。

### 開発段階について

本ツールは開発段階（ベータ版）です。バグ、不具合、誤動作、または公開ドキュメントと異なる応答を含む可能性があります。bitbank 公式のテスト環境ではなく、互換性や継続提供を保証するものではありません。

### AI エージェントによる処理結果について

本モックサーバが提供するデータを AI エージェント等が処理・生成した結果について、正確性、完全性、有用性、最新性を保証するものではありません。AI エージェント等による処理の結果、注文種別、価格、数量その他の取引条件が利用者の意図と異なる形で処理または実行される可能性があります。

### 金融商品取引法上の位置づけ

本ツールは情報提供および挙動確認・検証のみを目的として提供されるものであり、投資助言・代理業、投資勧誘、その他金融商品取引法上の行為を目的とするものではありません。

### 外部サービスへの依拠

本ツールは外部 API、LLM、第三者サービス等に依拠して提供するものであり、これらの仕様変更、停止、不具合等が生じた場合には、本ツールが正常に動作しない可能性があります。`BITBANK_MOCK_FILL_MODE=market` のときは公開ローソク足を取得します。

### 安全対策の補助性

本ツールに実装されているバリデーション、`/_control/` のアクセス制限その他の安全対策は、誤操作を減らすための補助機能であり、その完全な防止を保証するものではありません。認証ヘッダは既定では検証せず、検証を有効にしても本物の API と同じ判定である保証はありません。本物の API キーとシークレットを本モックに向けたり、本モックに設定したりしないでください。

### 利用者の責任

利用者は、本ツールにより提供・生成された情報および注文内容等を自身で十分に確認の上、自己の判断と責任において本ツールを利用し、投資判断、注文実行および取引を行うものとします。本モック上の約定・残高は仮想であり、bitbank 本番口座には反映されません。

### 損害の免責

当社は、本ツールの利用もしくは利用不能、または本ツールにより提供・生成された情報、AI エージェント等による処理結果もしくは取引操作に基づく投資判断・注文・取引等に関連して生じたいかなる損害についても、当社の故意または重過失による場合を除き、一切責任を負いません。

### APIキー・認証情報の管理

APIキーおよび取引に必要なパスワード等は利用者自身の責任において適切に管理してください。チャット欄や公開リポジトリその他第三者が閲覧可能な環境等へ APIキーや取引パスワード等の認証情報等を入力・掲載しないよう十分ご注意ください。

利用者による認証情報等の管理不備、誤入力、漏えい、第三者利用等により生じたいかなる損害についても、当社の故意または重過失による場合を除き、当社は一切責任を負いません。

## License

MIT
