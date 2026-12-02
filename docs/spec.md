# 仕様書

bitbank-lab-mock が外からどう見えるかを 1 つにまとめた文書です。このモックを実験環境として使い、その上に自分たちのクライアントや中間層を載せる人に向けて書いています。

- 位置づけと免責は [`README.md`](../README.md) にあります。bitbank 公式のテスト環境ではありません。
- この文書は要約です。細かい規則と実 API との差分は [`fidelity.md`](fidelity.md) にあり、食い違ったときはそちらに従います。
- 操作の手順は [`operations.md`](operations.md)、[`control.md`](control.md)、[`private-stream.md`](private-stream.md) にあります。

## 1. 全体像

1 プロセスのサーバが、1 つの口座の状態（注文・約定・仮想残高）を管理します。外から使える API は 3 種類で、どれも同じ状態を扱います。

| API | パス | 役割 | bitbank API との関係 |
| --- | --- | --- | --- |
| 互換ルート | `/v1/user/...` | 発注・取消・照会 | Private REST API と同じパスと応答形 |
| private stream | `/_stream/private` | 注文・約定・残高の変化の push | メッセージの形は同じ。配信は PubNub ではなく WebSocket |
| control | `/_control/...` | 約定させる・時計を動かす・障害を起こす | 対応するものは無い |

互換を主張する範囲は `btc_jpy` の指値です。それ以外は動きますが、実 API と同じ挙動は保証しません（[`plan-a-readiness.md`](plan-a-readiness.md)）。

## 2. 起動と動作モード

```bash
npm ci
BITBANK_MOCK_CONTROL=1 BITBANK_MOCK_CLOCK=virtual npm run dev   # http://127.0.0.1:14000
```

挙動を決める設定は 3 つです。環境変数の全体は [`README.md`](../README.md) の環境変数の節にあります。

| 環境変数 | 値 | 意味 |
| --- | --- | --- |
| `BITBANK_MOCK_CONTROL` | `1` | control を有効にする。約定モードの既定が `manual` になる |
| `BITBANK_MOCK_FILL_MODE` | `manual` / `market` | 指値の約定を手で起こすか、公開 API の 1 分足で自動で起こすか |
| `BITBANK_MOCK_CLOCK` | `real` / `virtual` | 記録する時刻を実時刻にするか、手で進める時計にするか |

同じ入力から同じ結果を得たい実験では、上のコマンドの組み合わせ（control 有効・`manual`・仮想時計）を使います。この組み合わせでは、約定も記録する時刻も、市場の値動きや実時刻に左右されません（成行注文を除く。4.3）。

## 3. 状態モデル

### 3.1 口座と残高

- 口座は 1 つです。初期残高は 1,000,000 円で、他の資産は 0 です。`POST /_control/reset` の `initialJpy` と `balances` で変えられます。
- 入出金はありません。残高が動くのは約定だけです。
- 未約定の注文は残高を拘束します。買いは `価格 × 残量 × (1 + 手数料率)` 円、売りは残量ぶんの base 資産です。発注時に足りなければ `60001` を返します。
- 拘束は約定・取消・拒否で残量に応じて外れます。

### 3.2 注文

種別は現物の指値（`limit`）と成行（`market`）だけです。状態は実 API と同じ 7 種類です。

| 状態 | 意味 | 到達する経路 |
| --- | --- | --- |
| `UNFILLED` | 未約定 | 指値の発注 |
| `PARTIALLY_FILLED` | 一部約定 | control の fill で数量を指定する |
| `FULLY_FILLED` | 全量約定（終端） | control の fill / tick、市場モードの足、成行の発注 |
| `CANCELED_UNFILLED` | 未約定のまま取消（終端） | 取消 |
| `CANCELED_PARTIALLY_FILLED` | 一部約定の後に取消（終端） | 取消 |
| `REJECTED` | 拒否（終端） | control の reject だけ |
| `INACTIVE` | トリガー待ち | 到達しない（逆指値を実装しないため） |

- 終端状態の注文は以後変わりません。
- 注文訂正のエンドポイントはありません。価格や数量を変えるには、取消と新規発注を組み合わせます。
- `CANCELED_PARTIALLY_FILLED` の注文は、`executed_amount` と約定の記録を保持します。
- `order_id` は 1 から増える整数です。`trade_id` は別の連番です。どちらも reset で 1 に戻ります。
- 同時に持てる未約定注文は口座全体で 30 本までです。31 本目の発注には `60011` を返します。

### 3.3 約定と手数料

- 指値の約定価格は、足による約定では指値そのものです。control の fill では、指値より不利にならない価格を指定できます。
- 手数料は単一の料率 0.12% で、買いも売りも quote 資産（円）で取ります。買いは約定代金に手数料を加えて払い、売りは約定代金から手数料を引いて受け取ります。
- `maker_taker` は、指値の約定を `maker`、成行の約定を `taker` と表示します。表示だけで、料率は変わりません。

### 3.4 不変量

状態は次の 6 本を常に満たします。起動時にも検査し、破っている状態ファイルでは起動しません。

1. `0 <= executed_amount <= start_amount`
2. 未約定の状態（`UNFILLED` / `INACTIVE` / `CANCELED_UNFILLED` / `REJECTED`）は約定量が 0、`CANCELED_PARTIALLY_FILLED` は 0 より大きい
3. `FULLY_FILLED` は、約定量が発注量と等しいときに限る
4. 終端状態の注文は変化しない
5. 注文ごとに、約定の数量の合計が約定量と一致し、約定代金の合計も一致する
6. どの資産も残高は負にならず、拘束額は残高を超えない

細則: fidelity.md の [注文状態](fidelity.md#注文状態)、[手数料](fidelity.md#手数料)、[拘束額](fidelity.md#拘束額)、[同時未約定注文の上限](fidelity.md#同時未約定注文の上限)、[6 本の不変量](fidelity.md#6-本の不変量)

## 4. 約定の起こし方

板はありません。指値は 1 分足で判定するか、control から注文を指定して約定させます。

### 4.1 manual モード

指値は自動では約定しません。control から起こします。

- `POST /_control/orders/:order_id/fill`: 注文を指定して約定させます。`amount` を指定すれば部分約定、省略すれば残量全部です。
- `POST /_control/tick`: 足を 1 本与えます。買いは安値が指値以下、売りは高値が指値以上の注文を、残量全部、指値の価格で約定させます。

### 4.2 market モード

公開 API の 1 分足を取得して、tick と同じ判定をします。

- 裏で監視はしません。互換ルートへのリクエスト（読み取りを含む）を受けるたびに、前回からの足を確かめます。
- 判定するのは閉じた足だけです。約定は、指値に届いた足が閉じた後の最初のリクエストで起きます。
- 足の取得に失敗しても互換ルートは成功を返します。取得の状況は `GET /_control/state` の `candles` で確かめます。

### 4.3 成行注文

モードによらず、発注の時点で公開 API の直近の終値を取り、その価格で全量約定させます。価格の上限はありません。終値が取れなければ `70001` を返し、注文は作りません。外部への通信が要るので、再現性が要る実験には向きません。

細則: fidelity.md の [指値の約定価格](fidelity.md#指値の約定価格)、[成行注文の価格上限](fidelity.md#成行注文の価格上限)

## 5. 互換ルート

### 5.1 共通の仕様

| 項目 | 挙動 |
| --- | --- |
| 応答の形 | 成功は `{"success":1,"data":{...}}`、失敗は `{"success":0,"data":{"code":番号}}` |
| HTTP ステータス | 失敗も 200 で返す。例外は、JSON として読めない本文（400。応答は上の形にならない）と、注入した 429 / 5xx |
| 未登録のパス | `/v1/user/` 配下は 200 と `20003`、それ以外は 404 と `10000` |
| 本文 | `content-type: application/json` で送る |
| 値の形 | 数量・価格・残高は固定桁の 10 進文字列、時刻はエポックミリ秒の数値、id は数値 |
| 桁 | `btc_jpy` は数量 4 桁・価格 0 桁。残高は円が 4 桁、他の資産が 8 桁（切り捨て） |
| ペア | API ドキュメントのペア一覧にある 62 ペアを受け付ける。桁を登録しているのは `btc_jpy` だけで、他は同じ桁を仮置きする。発注停止の 18 ペアへの発注は `70017` |
| 認証 | 既定では検証しない。キーとシークレットを設定したときだけ、API ドキュメントにある 2 方式の署名を検証する |
| レート制限 | 回数は数えない。429 は control から注入したときだけ返る |

### 5.2 エンドポイント

| メソッドとパス | 動作 |
| --- | --- |
| `POST /v1/user/spot/order` | 発注。`pair` / `amount` / `side` / `type` と、指値なら `price`。`amount` と `price` は 10 進の文字列か数値 |
| `GET /v1/user/spot/order` | 注文 1 本の照会。無ければ `50009` |
| `POST /v1/user/spot/orders_info` | 複数の照会。無い id は結果から除くだけで、エラーにしない。件数の上限は無い |
| `GET /v1/user/spot/active_orders` | 未約定（`UNFILLED` / `PARTIALLY_FILLED`）の一覧。`count` / `from_id` / `end_id` / `since` / `end` で絞る |
| `GET /v1/user/spot/trade_history` | 約定の一覧。既定は新しい順。`count` が 1000 を超えるときは 1000 件に切り詰める |
| `POST /v1/user/spot/cancel_order` | 取消。取消済みは `50026`、約定済みは `50027`、無い注文と拒否済みは `50009` |
| `POST /v1/user/spot/cancel_orders` | 一括取消。30 件まで（超過は `40015`）。解決しない id は飛ばす。終端の注文が混ざると、1 件も取り消さずにエラーを返す |
| `GET /v1/user/assets` | 残高。`free_amount = onhand_amount - locked_amount` が文字列のまま成り立つ |
| `GET /v1/user/subscribe` | ダミーの `pubnub_channel` / `pubnub_token` を返す。private stream の接続では使わない |

### 5.3 応答のオブジェクト

- 注文: `order_id` / `pair` / `side` / `type` / `start_amount` / `remaining_amount` / `executed_amount` / `price`（指値だけ）/ `post_only`（指値だけ。常に `false`）/ `average_price` / `ordered_at` / `expire_at`（常に `null`）/ `canceled_at`（取消済みだけ）/ `user_cancelable` / `status`
- 約定: `trade_id` / `order_id` / `pair` / `side` / `type` / `amount` / `price` / `maker_taker` / `fee_amount_base`（常に `"0"`）/ `fee_amount_quote` / `fee_occurred_amount_quote` / `executed_at`
- 資産: `asset` / `free_amount` / `onhand_amount` / `locked_amount` / `amount_precision` / `withdrawing_amount`（常に 0）ほか、API ドキュメントの表にあるフィールド。固定の 10 資産に、残高か拘束を持つ資産を足して返します。

信用取引と逆指値のフィールド（`position_side` / `trigger_price` など）は、キーごと出しません。

### 5.4 エラーコード

| 分類 | コード |
| --- | --- |
| 必須パラメータの欠落 | `pair` `30009` / `amount` `30001` / `price` `30012` / `side` `30013` / `type` `30015` / `order_id` `30006` / `order_ids` `30007` |
| 不正な値 | `pair` `40017` / `amount` `40001` / `price` `40020` / `side` `40021` / `type` `40024` / `order_id` `40013` / `order_ids` `40014` |
| 絞り込みの不正な値 | `count` `40006` / `end` `40007` / `end_id` `40008` / `from_id` `40009` / `since` `40022` |
| 注文の状態 | 見つからない `50009` / 取消済み `50026` / 約定済み `50027` |
| 口座と制限 | 残高不足 `60001` / 同時未約定 30 本超 `60011` / 一括取消 30 件超 `40015` / 発注停止のペア `70017` |
| その他 | 特定できない不正値 `20003` / 内部の失敗（状態を書き出せない、成行の価格が取れない）`70001` / 注入した 429 `10009` |

数量や価格の桁が合わない値と、0 以下の値は、欠落ではなく不正な値のエラーになります。全 error code は網羅していません。

細則: fidelity.md の [エラーコード](fidelity.md#エラーコード)、[パラメータの型強制](fidelity.md#パラメータの型強制)、[認証](fidelity.md#認証)、[レート制限](fidelity.md#レート制限)

## 6. private stream

`ws://<host>:<port>/_stream/private` に WebSocket で繋ぎます。PubNub ではないので、PubNub SDK のままでは繋がりません。認証は見ません。

| `method` | 届くとき | 中身 |
| --- | --- | --- |
| `spot_order_new` | 注文が新しく現れた | 注文オブジェクトに `executed_at` と `is_just_triggered` を加えたもの |
| `spot_order` | 既にある注文が変わった（約定・取消・拒否） | 同上 |
| `spot_trade` | 約定した | `trade_history` と同じ約定オブジェクト |
| `asset_update` | 残高か拘束額が変わった | 変わった資産 1 つ |

- 1 フレームに `{"message":{"method":...,"params":[...]}}` が 1 つで、`params` の要素は常に 1 つです。
- 注文のメッセージは、その時点の注文の全体（`status` / `executed_amount` / `remaining_amount` など）を載せます。差分ではありません。シーケンス番号はありません。
- 1 回の変化の中は、注文、約定、資産の順に送ります。モックは自分からは順序を入れ替えず、重複も欠落も起こしません。起こすときは control を使います（7.3）。
- 接続した時点の状態は送りません。接続してから REST で取り直してください。
- HTTP の応答より先に届くことがあります。
- 成行は `spot_order_new` が 1 通だけ、`FULLY_FILLED` で届きます。
- `asset_update` のキーは既定で camelCase です。API ドキュメントの表と例が食い違っているので、`BITBANK_MOCK_STREAM_ASSET_KEYS=snake` で snake_case に切り替えられます。
- `spot_order_invalidation` は送りません。

細則: fidelity.md の [private stream](fidelity.md#private-stream) から始まる一連の節

## 7. control

`BITBANK_MOCK_CONTROL=1` のときだけ使えます。応答は `success` / `data` の形ではない普通の JSON で、失敗は HTTP ステータス（400 / 403 / 404 / 409 / 503）で返します。ループバック以外からは `X-Control-Token` が要ります。経路ごとの詳細は [`control.md`](control.md) にあります。

### 7.1 状態の操作

| 経路 | 動作 |
| --- | --- |
| `GET /_control/state` | 状態の全体と、書き出しの状況（`persist`）、足の取得の状況（`candles`）を返す |
| `POST /_control/reset` | 状態を初期化する。private stream の接続は close code `1012` で閉じ、保留・接続拒否・登録した障害も捨てる |
| `POST /_control/orders/:order_id/fill` | 注文を約定させる（`amount` と `price` は任意） |
| `POST /_control/orders/:order_id/reject` | 未約定の注文を `REJECTED` にする |
| `POST /_control/tick` | 足を 1 本与える（`{pair, price}` か `{pair, candle}`） |

### 7.2 時計

`POST /_control/clock` で時計を動かします。`{lastTickAt}` で時刻を指定するか、`{advanceMs}` で進めます（1 回で 24 時間まで）。注文・約定・残高は残ります。意味は 8 章を見てください。

### 7.3 private stream の障害

| 経路 | 動作 |
| --- | --- |
| `POST /_control/stream/hold` | 以後のメッセージを送らずに溜める（10,000 通まで） |
| `GET /_control/stream/held` | 溜めたメッセージを番号付きで返す |
| `POST /_control/stream/release` | `{order: [番号, ...]}` の順に送って保留を解く。同じ番号を 2 度書けば重複、書かなければ欠落 |
| `POST /_control/stream/disconnect` | 接続をすべて close code `1001` で閉じる。状態は残る |
| `POST /_control/stream/refuse` / `accept` | 新しい接続を 503 で拒否する状態にする / 戻す |

### 7.4 REST の障害

`POST /_control/faults` に `{method, path, kind, count}` を送ると、その互換ルートへの次の `count` 回のリクエストに障害を起こします。

| `kind` | リクエストの処理 | 利用側に返るもの |
| --- | --- | --- |
| `rate_limit` | しない | HTTP 429 と `10009` |
| `server_error` | しない | 5xx（本文は JSON でない文字列） |
| `no_response` | する | 応答なしで接続が切れる |
| `server_error_after_apply` | する | 5xx |

下の 2 つは、発注などを通常どおり処理してから応答だけを落とします。利用側からは成否が分かりませんが、照会と private stream には結果が現れます。

保留・接続拒否・登録した障害はメモリにだけあり、reset と再起動で消えます。

## 8. 時刻

| | 実時刻（既定） | 仮想時計（`BITBANK_MOCK_CLOCK=virtual`） |
| --- | --- | --- |
| `ordered_at` / `canceled_at` / fill の約定時刻 | 実時刻 | 時計の値 |
| 時計の進み方 | 実時刻どおり | 自分では進まない。`/_control/clock` と `/_control/tick` でだけ動く |
| 使える条件 | 常に | control 有効かつ `manual` のときだけ。他の組み合わせでは起動しない |

- 仮想時計では、時計を進めない限り、続けて出した注文の `ordered_at` は同じ値になります。前後は `order_id` で分かります。
- 既存の注文・約定・取消の時刻より前へは戻せません。戻すには reset を使います。
- 時計は状態ファイルに残り、再起動しても続きます。
- 認証の時刻の窓だけは、仮想時計でも実時刻で見ます。

細則: fidelity.md の [仮想時計](fidelity.md#仮想時計)、[control の時計](fidelity.md#control-の時計)

## 9. 永続化と再起動

- 状態が変わるたびに、全体を状態ファイル（既定は `~/.bitbank-mock/sessions/default/state.json`）へ原子的に書き出します。
- 再起動すると、注文・約定・残高・採番・時計を引き継ぎます。
- 書き出しに失敗すると、以後は状態を変えるリクエストをエラーにします（互換ルートは `70001`、control は 503）。照会は通ります。復帰は再起動です。
- 同じ状態ファイルを 2 つのプロセスからは使えません。並列に流すときは `BITBANK_MOCK_STATE_PATH` を分けます。
- 壊れた状態ファイルと、不変量を破る状態ファイルでは起動しません。自動では直しません。

細則: fidelity.md の [状態の永続化](fidelity.md#状態の永続化)、[同一状態ファイルの多重起動](fidelity.md#同一状態ファイルの多重起動)

## 10. 再現できる事象

| 事象 | 操作 |
| --- | --- |
| 部分約定 | fill に `amount` を指定する |
| 部分約定の後の取消 | fill の後に `cancel_order`。`CANCELED_PARTIALLY_FILLED` になり、`executed_amount` が残る |
| 取引所側の拒否 | reject |
| 通知の重複・順序の入れ替わり・欠落 | hold、変化を起こす、release の `order` で並べる |
| 通知の遅れ | hold しておき、後で release する |
| stream の切断と、繋ぎ直せない時間 | refuse、disconnect、後で accept |
| 応答不明（処理は成功している） | faults の `no_response` / `server_error_after_apply` |
| 429 と 5xx（処理されていない） | faults の `rate_limit` / `server_error` |
| 時間の経過 | 仮想時計を進める |
| プロセスの再起動 | サーバを止め、同じ状態ファイルで起動する |
| 同時未約定の上限、残高不足 | 30 本発注して 31 本目、残高を超える発注 |
| 初期状態へ戻す | reset |

発注から約定、切断までの一連は [`examples/scenario-plan-a.sh`](../examples/scenario-plan-a.sh) で流せます。

## 11. 実装していないもの

- 板と気配。成行の約定価格は直近の終値で、板の厚みは反映しません。
- 信用取引と証拠金、逆指値などの注文種別、`post_only`、注文の有効期限、注文訂正
- 入出金、複数の口座
- 回数を数えるレート制限、サーキットブレーカー
- PubNub での配信、`spot_order_invalidation`
- 時間で遅らせる障害、乱数で起こす障害、private stream の接続ごとの障害
- API キーの権限、IP アドレスの制限、複数のキー
- public REST API

## 12. 実 API との差と未確認の点

公開ドキュメントに準拠した近似で、実 API を測って合わせた箇所と、推測で決めた箇所があります。どれがどちらかは fidelity.md に項目ごとに書いてあります。利用側の設計に効きやすいものを挙げます。

- 約定は足が指値に触れたかで決まり、板の順番や数量は見ません。足による約定は常に残量全部で、部分約定は control からだけ起きます。
- 手数料は単一の料率です。実 API の maker / taker の料率やキャンペーンは反映しません。
- `btc_jpy` 以外のペアの桁は仮置きです。
- 内部の計算は倍精度の浮動小数点です。応答は固定桁の文字列ですが、整数の最小単位では保持していません。
- private stream はモックからは順序どおり・重複なしで届きます。実 API は順序を保証しません。
- `REJECTED` になる条件、成行の価格の扱い、認証の失敗に返す番号などは推測です。

実 API の挙動が分かっていない点は、fidelity.md の各節に「未確認」として挙げています。

## 13. 版

`package.json` の `version` は `0.1.0` のまま更新していません。渡すとき・報告するときは commit SHA を使います（[`operations.md`](operations.md) の「どのリビジョンを渡すか」）。
