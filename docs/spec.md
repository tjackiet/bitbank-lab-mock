# 仕様書

bitbank-lab-mock の仕様をまとめた文書です。このモックに接続するクライアントを実装する人に向けて書いています。

- 位置づけと免責は [`README.md`](../README.md) にあります。bitbank 公式のテスト環境ではありません。
- この文書は要約です。詳細と実 API との差分は [`fidelity.md`](fidelity.md) にあります。記述が食い違う場合は fidelity.md を優先してください。
- 操作の手順は [`operations.md`](operations.md)、[`control.md`](control.md)、[`private-stream.md`](private-stream.md) にあります。

## 1. 全体像

1 つのサーバプロセスが、1 つの口座の注文・約定・残高を管理します。API は次のとおりで、どれも同じ口座のデータを扱います。

| API | パス | 役割 | bitbank API との関係 |
| --- | --- | --- | --- |
| 互換ルート | `/v1/user/...` | 発注・取消・照会 | Private REST API と同じパスと応答形式 |
| private stream | `/_stream/private` | 注文・約定・残高の変化の通知 | メッセージの形式は同じ。配信は PubNub ではなく WebSocket |
| control | `/_control/...` | 約定させる、時計を進める、障害を発生させる | 対応するものは無い |

実 API との互換性を目指しているのは `btc_jpy` の指値注文です。それ以外も動作しますが、実 API と同じ挙動は保証しません。

注文・約定・残高は、状態ファイル（既定のファイル名は `state.json`）に保存します。サーバは起動時にこのファイルを読み込み、前回の続きから再開します（9 章）。

## 2. 起動と動作モード

```bash
npm ci
BITBANK_MOCK_CONTROL=1 BITBANK_MOCK_CLOCK=virtual npm run dev   # http://127.0.0.1:14000
```

主な設定は次のとおりです。環境変数の一覧は [`README.md`](../README.md) の「環境変数」にあります。

| 環境変数 | 値 | 意味 |
| --- | --- | --- |
| `BITBANK_MOCK_CONTROL` | `1` | control を有効にする。約定モードの既定が `manual` になる |
| `BITBANK_MOCK_FILL_MODE` | `manual` / `market` | 指値注文を control の操作で約定させるか、公開 API の 1 分足をもとに自動で約定させるか |
| `BITBANK_MOCK_CLOCK` | `real` / `virtual` | 注文や約定の時刻に実時刻を使うか、control で進める仮想時計を使うか |

毎回同じ結果を再現したい場合は、上のコマンドの設定（control 有効、`manual`、仮想時計）を使います。この設定では、約定も時刻も、市場の値動きや実時刻の影響を受けません（成行注文を除く。4.3）。

## 3. 口座・注文・約定

### 3.1 口座と残高

- 口座は 1 つです。初期残高は 1,000,000 円で、他の資産は 0 です。`POST /_control/reset` の `initialJpy` と `balances` で変えられます。
- 数量、価格、代金（数量 × 価格）と、reset で指定する残高の上限は `1e15` です。超える発注はエラーになります（数量と代金は `40001`、指値の価格は `40020`）。
- 数量・価格・代金・手数料・残高は、内部では 10 進のまま正確に計算します（小数 18 桁まで）。数値で送られ、桁からわずかに外れた値（`0.1 + 0.2` で計算した `0.30000000000000004` など）は、最も近い桁の値に寄せて受け付けます。文字列で送られた値は寄せず、桁に載っていなければエラーにします。reset で指定する残高は、円が小数 8 桁、他の資産が小数 10 桁までです。
- 入出金はありません。残高が変わるのは約定のときだけです。
- 未約定の注文は、必要な残高をロックします（`locked_amount`）。買い注文は `価格 × 残量 × (1 + 手数料率)` 円、売り注文は残量と同じ数量の base 資産です。残高が足りない発注には `60001` を返します。
- ロックは、約定・取消・拒否のときに、その分だけ解除されます。

### 3.2 注文

注文の種類は現物の指値（`limit`）と成行（`market`）だけです。ステータス（`status`）は実 API と同じ 7 種類です。

| ステータス | 意味 | そのステータスになる操作 |
| --- | --- | --- |
| `UNFILLED` | 未約定 | 指値の発注 |
| `PARTIALLY_FILLED` | 一部約定 | control の fill で数量を指定する |
| `FULLY_FILLED` | 全量約定 | control の fill / tick、market モードの 1 分足、成行の発注 |
| `CANCELED_UNFILLED` | 未約定のまま取消 | 取消 |
| `CANCELED_PARTIALLY_FILLED` | 一部約定の後に取消 | 取消 |
| `REJECTED` | 拒否 | control の reject だけ |
| `INACTIVE` | トリガー待ち | このモックでは使われない（逆指値を実装していないため） |

- `FULLY_FILLED`、`CANCELED_UNFILLED`、`CANCELED_PARTIALLY_FILLED`、`REJECTED` になった注文は、その後変化しません。
- 注文訂正のエンドポイントはありません。価格や数量を変えるには、取消と新規発注を組み合わせます。
- `CANCELED_PARTIALLY_FILLED` の注文には、`executed_amount` と約定の記録が残ります。
- 取り消した注文と `REJECTED` の注文の `remaining_amount` は 0 になりません。約定しなかった数量（`start_amount − executed_amount`）を返します。注文が終わったかどうかは `status` で判定します。
- `order_id` は 1 から始まる連番です。`trade_id` も別の連番です。どちらも reset で 1 に戻ります。
- 同時に出せる未約定の注文は、口座全体で 30 件までです。31 件目の発注には `60011` を返します。

### 3.3 約定と手数料

- 1 分足による約定では、約定価格は指値と同じです。control の fill では、指値と同じか、注文者に有利な価格（買いは指値以下、売りは指値以上）を指定できます。
- 手数料は単一の料率 0.12% で、買いも売りも quote 資産（`btc_jpy` なら円）から差し引きます。買いは約定代金に手数料を加えた額を支払い、売りは約定代金から手数料を引いた額を受け取ります。
- `maker_taker` は、指値注文の約定では `maker`、成行注文の約定では `taker` になります。どちらでも料率は同じです。

### 3.4 データの整合性

モックの API で操作する限り、注文・約定・残高は次の 6 つの条件を満たします。起動時には状態ファイルを検査し（条件 4 を除く）、満たさなければ起動しません。古い形式から移行した状態ファイルなどの例外は、fidelity.md の [不変量をどこで担保するか](fidelity.md#不変量をどこで担保するか) にあります。

1. `0 <= executed_amount <= start_amount`
2. `UNFILLED` / `INACTIVE` / `CANCELED_UNFILLED` / `REJECTED` の注文は約定量が 0、`CANCELED_PARTIALLY_FILLED` の注文は 0 より大きい
3. `FULLY_FILLED` になるのは、約定量が発注量と等しいときだけである
4. 約定済み・取消済み・拒否の注文は変化しない
5. 注文ごとに、約定の数量の合計が約定量と一致し、約定代金の合計も一致する
6. どの資産も残高は負にならず、ロック額は残高を超えない

詳細: fidelity.md の [注文状態](fidelity.md#注文状態)、[手数料](fidelity.md#手数料)、[ロック額](fidelity.md#ロック額)、[同時未約定注文の上限](fidelity.md#同時未約定注文の上限)、[6 本の不変量](fidelity.md#6-本の不変量)

## 4. 約定のさせ方

板はありません。指値注文は、1 分足をもとに判定するか、control で注文を指定して約定させます。

### 4.1 manual モード

指値注文は自動では約定しません。control の次の操作で約定させます。

- `POST /_control/orders/:order_id/fill`: 注文を指定して約定させます。`amount` を指定すれば部分約定、省略すれば残量すべてが約定します。
- `POST /_control/tick`: 1 分足を 1 本渡します。安値が指値以下の買い注文と、高値が指値以上の売り注文が、残量すべて、指値の価格で約定します。対象は、足の開始時刻（省略すると現在時刻）以前に発注した注文です。

### 4.2 market モード

公開 API から 1 分足を取得し、tick と同じ方法で判定します。

- バックグラウンドでの監視はしていません。互換ルートへのリクエスト（照会を含む）を処理するときに、前回の判定以降の足を調べます。
- 判定をしないリクエストもあります。`GET /v1/user/subscribe` と、認証に失敗したリクエストでは判定をしません。パラメータの不正でエラーになるリクエストは、エラーの種類によって、判定をする場合としない場合があります。状態ファイルへの書き込みに失敗して更新を止めている間（9 章）も、判定をしません。
- 判定に使うのは確定した足だけです。そのため約定が起きるのは、価格が指値に達した足が確定した後に、最初に判定をするリクエストのときです。対象になるのは発注より後に始まった足なので、発注から約定までは最短でも 1 分かかります。
- 足の取得に失敗しても、それが原因でリクエストがエラーになることはありません。失敗した範囲は取り直さないので、その間に指値に達していた注文は約定しないまま残ります。取得の状況は `GET /_control/state` の `candles` で確認できます。

### 4.3 成行注文

モードに関係なく、発注時に公開 API から直近の終値を取得し、その価格で全量を約定させます。約定価格の許容幅（直近の価格から何 % まで、のような制限）はありません。終値を取得できないときと、終値が数値の上限 `1e15` を超えるときは `70001` を返し、注文は作りません。外部との通信が必要なので、結果を再現したい場合には向きません。

詳細: fidelity.md の [指値の約定価格](fidelity.md#指値の約定価格)、[成行注文の価格上限](fidelity.md#成行注文の価格上限)

## 5. 互換ルート

### 5.1 共通の仕様

| 項目 | 挙動 |
| --- | --- |
| 応答の形式 | 成功は `{"success":1,"data":{...}}`、失敗は `{"success":0,"data":{"code":番号}}` |
| HTTP ステータス | 互換ルートは失敗も 200 で返す。200 以外になるのは、JSON として解釈できない本文（400）、上限の 1 MiB を超える本文（413）、`application/json` でも `text/plain` でもない形式の本文（415）、control で発生させた障害（429 / 5xx）、モック内部の想定外のエラー（500）。400、413、415、5xx の応答は上の形式にならない |
| 未登録のパス | `/v1/user/` 配下は 200 と `20003`、それ以外は 404 と `10000`。`/_control/` 配下だけは、上の形式でない 404 を返す |
| 本文 | `content-type: application/json` で送る |
| 値の形式 | 数量・価格・残高は固定桁の 10 進文字列、時刻はエポックミリ秒の数値、id は数値 |
| 桁 | `btc_jpy` は数量 4 桁・価格 0 桁。残高は円が 4 桁、他の資産が 8 桁（切り捨て） |
| ペア | API ドキュメントのペア一覧にある 62 ペアを受け付ける。桁を登録しているのは `btc_jpy` だけで、他のペアには同じ桁を仮に適用している。発注停止の 18 ペアへの発注には `70017` を返す |
| 認証 | 既定では検証しない。キーとシークレットを設定したときだけ、API ドキュメントにある 2 方式の署名を検証する |
| レート制限 | リクエスト数による制限は無い。429 を返すのは control で発生させたときだけ |

### 5.2 エンドポイント

| メソッドとパス | 動作 |
| --- | --- |
| `POST /v1/user/spot/order` | 発注。`pair` / `amount` / `side` / `type` と、指値なら `price`。`amount` と `price` は 10 進の文字列か数値。`position_side`、`trigger_price`、`post_only: true` を付けるとエラーを返す |
| `GET /v1/user/spot/order` | 注文 1 件の照会。存在しない注文には `50009` |
| `POST /v1/user/spot/orders_info` | 複数の注文の照会。存在しない id は結果に含めず、エラーにもしない。件数の上限は無い |
| `GET /v1/user/spot/active_orders` | 未約定（`UNFILLED` / `PARTIALLY_FILLED`）の注文の一覧。`count` / `from_id` / `end_id` / `since` / `end` で絞り込む |
| `GET /v1/user/spot/trade_history` | 約定の一覧。既定は新しい順。`count` が 1000 を超えるときは 1000 件に切り詰める |
| `POST /v1/user/spot/cancel_order` | 取消。取消済みには `50026`、約定済みには `50027`、存在しない注文と拒否された注文には `50009` |
| `POST /v1/user/spot/cancel_orders` | 一括取消。30 件まで（超えると `40015`）。存在しない id は無視する。約定済み・取消済み・拒否された注文が含まれていると、1 件も取り消さずにエラーを返す。取り消せる注文が 1 件も無ければ `50009` |
| `GET /v1/user/assets` | 残高。`free_amount = onhand_amount - locked_amount` が、応答の文字列の値どうしで成り立つ |
| `GET /v1/user/subscribe` | ダミーの `pubnub_channel` / `pubnub_token` を返す。private stream の接続には使わない |

### 5.3 応答のオブジェクト

- 注文: `order_id` / `pair` / `side` / `type` / `start_amount` / `remaining_amount` / `executed_amount` / `price`（指値だけ）/ `post_only`（指値だけ。常に `false`）/ `average_price` / `ordered_at` / `expire_at`（常に `null`）/ `canceled_at`（取消済みだけ）/ `user_cancelable` / `status`
- 約定: `trade_id` / `order_id` / `pair` / `side` / `type` / `amount` / `price` / `maker_taker` / `fee_amount_base`（常に `"0"`）/ `fee_amount_quote` / `fee_occurred_amount_quote` / `executed_at`
- 資産: `asset` / `free_amount` / `onhand_amount` / `locked_amount` / `amount_precision` / `withdrawing_amount`（常に 0）ほか、API ドキュメントの表にあるフィールド。固定の 10 資産に加えて、残高かロック額がある資産を返します。

信用取引と逆指値のフィールド（`position_side` / `trigger_price` など）は、応答に含めません。

### 5.4 エラーコード

| 分類 | コード |
| --- | --- |
| 必須パラメータの欠落 | `pair` `30009` / `amount` `30001` / `price` `30012` / `side` `30013` / `type` `30015` / `order_id` `30006` / `order_ids` `30007` |
| 不正な値 | `pair` `40017` / `amount` `40001` / `price` `40020` / `side` `40021` / `type` `40024` / `order_id` `40013` / `order_ids` `40014` |
| 実装していない項目 | `position_side` `40164` / `trigger_price` `40112` / `post_only: true` `40113`（成行は `40114`） |
| 絞り込みの不正な値 | `count` `40006` / `end` `40007` / `end_id` `40008` / `from_id` `40009` / `since` `40022` |
| 注文の状態 | 見つからない `50009` / 取消済み `50026` / 約定済み `50027` |
| 口座と制限 | 残高不足 `60001` / 同時未約定 30 件超 `60011` / 一括取消 30 件超 `40015` / 発注停止のペア `70017` |
| その他 | どのパラメータが不正か特定できない `20003` / 内部エラー（状態ファイルに書き出せない、成行の価格を取得できない）`70001` / control で発生させた 429 `10009` |

数量や価格の桁が合わない値と 0 以下の値は、欠落ではなく不正な値として扱います（価格を検査するのは指値だけで、成行注文に付けた `price` は数値として読めるかだけを見ます）。取消（`cancel_order` / `cancel_orders`）では、`pair` が無いときと文字列でないときに `20003` を返します。ここに挙げたのは主なもので、実 API のすべてのエラーコードを実装しているわけではありません。

詳細: fidelity.md の [エラーコード](fidelity.md#エラーコード)、[発注で受け付けない項目](fidelity.md#発注で受け付けない項目)、[パラメータの型強制](fidelity.md#パラメータの型強制)、[認証](fidelity.md#認証)、[レート制限](fidelity.md#レート制限)

## 6. private stream

`ws://<host>:<port>/_stream/private` に WebSocket で接続します。PubNub ではないので、PubNub SDK では接続できません。接続時の認証はありません。ただし、外部の Web ページからの接続（`Origin` ヘッダがループバックでないもの）には 403 を返します。

| `method` | 送るタイミング | 内容 |
| --- | --- | --- |
| `spot_order_new` | 注文が作られたとき | 注文オブジェクトに `executed_at` と `is_just_triggered` を加えたもの |
| `spot_order` | 既存の注文が変化したとき（約定・取消・拒否） | 同上 |
| `spot_trade` | 約定したとき | `trade_history` と同じ約定オブジェクト |
| `asset_update` | 残高かロック額が変わったとき | 変わった資産 1 つ |

- 1 フレームに `{"message":{"method":...,"params":[...]}}` が 1 つ入り、`params` の要素は常に 1 つです。
- 注文のメッセージには、その時点の注文全体（`status` / `executed_amount` / `remaining_amount` など）が入ります。差分ではありません。シーケンス番号はありません。
- 1 回の変化で複数のメッセージを送るときは、注文、約定、資産の順です。モックが順序を入れ替えたり、重複や欠落を起こしたりすることはありません。意図的に起こすには control を使います（7.3）。
- 接続時点の状態は送りません。接続後に REST で取得してください。
- メッセージが HTTP の応答より先に届くことがあります。
- 成行注文では、注文の通知は `FULLY_FILLED` の `spot_order_new` 1 通だけです（`UNFILLED` の通知はありません）。約定と残高の通知は、指値の約定と同じように届きます。
- `asset_update` のキーは既定で camelCase です。API ドキュメントの表と例が食い違っているので、`BITBANK_MOCK_STREAM_ASSET_KEYS=snake` で snake_case に切り替えられます。
- `spot_order_invalidation` は送りません。

詳細: fidelity.md の [private stream](fidelity.md#private-stream) から始まる一連の節

## 7. control

`BITBANK_MOCK_CONTROL=1` のときだけ使えます。応答は互換ルートの形式（`success` / `data`）ではなく、通常の JSON です。失敗は HTTP ステータス（400 / 403 / 404 / 409 / 503）で表します。手元からのリクエスト（接続元と `Host` がループバックで、`Origin` が無いかループバック）はそのまま通り、それ以外には `X-Control-Token` が必要です。各エンドポイントの詳細は [`control.md`](control.md) にあります。

### 7.1 データの操作

| エンドポイント | 動作 |
| --- | --- |
| `GET /_control/state` | 注文・約定・残高の全体（数量・価格・残高は 10 進の文字列）と、状態ファイルへの書き出しの状況（`persist`）、足の取得の状況（`candles`）を返す |
| `POST /_control/reset` | 初期状態に戻す。private stream の接続は close code `1012` で閉じ、保留、接続拒否、登録した障害も解除する |
| `POST /_control/orders/:order_id/fill` | 注文を約定させる（`amount` と `price` は任意） |
| `POST /_control/orders/:order_id/reject` | 未約定の注文を `REJECTED` にする |
| `POST /_control/tick` | 1 分足を 1 本渡す（`{pair, price}` か `{pair, candle}`） |

### 7.2 時計

`POST /_control/clock` で時計を動かします。`{lastTickAt}` で時刻を指定するか、`{advanceMs}` で進めます（1 回で 24 時間まで）。注文・約定・残高は変わりません。時刻の扱いは 8 章にあります。

### 7.3 private stream の障害

| エンドポイント | 動作 |
| --- | --- |
| `POST /_control/stream/hold` | 以後のメッセージを送らずに保留する（10,000 通まで） |
| `GET /_control/stream/held` | 保留中のメッセージを番号付きで返す |
| `POST /_control/stream/release` | `{order: [番号, ...]}` の順に送り、保留を解除する。同じ番号を 2 回指定すると重複、指定しないと欠落を再現できる |
| `POST /_control/stream/disconnect` | すべての接続を close code `1001` で閉じる。注文・約定・残高は変わらない |
| `POST /_control/stream/refuse` / `accept` | 新しい接続を 503 で拒否する / 拒否をやめる |

### 7.4 REST の障害

`POST /_control/faults` に `{method, path, kind, count}` を送ると、その互換ルートへの次の `count` 回のリクエストに障害を発生させます。

| `kind` | リクエストの処理 | クライアントに返る応答 |
| --- | --- | --- |
| `rate_limit` | しない | HTTP 429 と `10009` |
| `server_error` | しない | 5xx（本文は JSON でない文字列） |
| `no_response` | する | 応答を返さずに接続を切る |
| `server_error_after_apply` | する | 5xx |

`no_response` と `server_error_after_apply` は、リクエストを通常どおり処理したうえで、応答だけを失敗させます。クライアントには成否が分かりませんが、照会と private stream には結果が反映されます。

保留、接続拒否、登録した障害はメモリ上にだけ保持し、reset と再起動で消えます。

## 8. 時刻

| | 実時刻（既定） | 仮想時計（`BITBANK_MOCK_CLOCK=virtual`） |
| --- | --- | --- |
| `ordered_at` / `canceled_at` / fill の約定時刻 | 実時刻 | 時計の値 |
| 時計の進み方 | 実時刻どおり | 自動では進まない。`/_control/clock` と `/_control/tick` でだけ進む |
| 使える条件 | 常に | control 有効かつ `manual` のときだけ。他の組み合わせでは起動しない |

- 仮想時計では、時計を進めない限り、続けて出した注文の `ordered_at` は同じ値になります。順序は `order_id` で判別できます。
- 仮想時計では、既存の注文・約定・取消の時刻より前には時計を戻せません。戻すには reset を使います。実時刻モードでは、この制限はありません。
- 時計の値は状態ファイルに保存され、再起動後も続きから進みます。
- 認証で使う時刻（ACCESS-TIME-WINDOW の判定）と、成行注文の価格を取得する範囲は、仮想時計のときも実時刻です。
- 仮想時計の最初の値は、状態ファイルが無い状態で起動したときと reset したときの実時刻です。時刻まで再現するには、最初に `POST /_control/clock` の `{lastTickAt}` で時計を決まった値に合わせます。

詳細: fidelity.md の [仮想時計](fidelity.md#仮想時計)、[control の時計](fidelity.md#control-の時計)

## 9. 永続化と再起動

- 状態ファイル（既定は `~/.bitbank-mock/sessions/default/state.json`）には、注文・約定・残高、ID の連番、時計の値をまとめて保存します。保存先は `BITBANK_MOCK_STATE_PATH` で変えられます。
- 注文・約定・残高が変わるたびに、全体を書き出します。書き込みの途中でプロセスが止まっても、壊れたファイルは残りません。
- 状態ファイルの形式は v4 で、数量・価格・残高を 10 進の文字列で保存します。古い形式（v1〜v3）は読み込むときに移行し、次に書き出すときに v4 になります。v4 になったファイルは、以前の版のモックでは読めません。
- サーバは起動時に状態ファイルを読み込み、前回の続きから再開します。
- 状態ファイルへの書き込みに失敗すると、サーバは以降、状態を変えるリクエスト（発注、取消、control の fill / reject / tick / clock / reset）にエラーを返します（互換ルートは `70001`、control は 503）。書き込みに失敗したリクエストにもエラーを返しますが、その変更はメモリに残り、照会に出ます。`BITBANK_MOCK_PERSIST_FAILURE=ignore` を指定したときは、エラーにせず動作を続けます。照会は使えます。元に戻すには再起動します。
- 同じ状態ファイルを複数のプロセスで同時に使うことはできません。複数のプロセスを並行して動かすときは、`BITBANK_MOCK_STATE_PATH` をプロセスごとに分けます。
- 状態ファイルが壊れている場合や、3.4 の条件を満たさない場合は、サーバは起動しません（例外は 3.4）。自動修復はしません。

詳細: fidelity.md の [状態の永続化](fidelity.md#状態の永続化)、[同一状態ファイルの多重起動](fidelity.md#同一状態ファイルの多重起動)

## 10. 再現できる事象

| 事象 | 操作 |
| --- | --- |
| 部分約定 | fill に `amount` を指定する |
| 部分約定の後の取消 | fill の後に `cancel_order`。`CANCELED_PARTIALLY_FILLED` になり、`executed_amount` が残る |
| 取引所による注文の拒否 | reject |
| 通知の重複、順序の入れ替わり、欠落 | hold してから注文や約定を起こし、release の `order` で並べる |
| 通知の遅れ | hold しておき、後で release する |
| stream の切断と、再接続できない時間 | refuse、disconnect、後で accept |
| 処理は成功したのに応答が返らない、または失敗が返る | faults の `no_response` / `server_error_after_apply` |
| 処理されずに 429 や 5xx が返る | faults の `rate_limit` / `server_error` |
| 時間の経過 | 仮想時計を進める |
| プロセスの再起動 | サーバを止め、同じ状態ファイルで起動する |
| 同時未約定の上限、残高不足 | 30 件発注した後の 31 件目、残高を超える発注 |
| 初期状態に戻す | reset |

発注から約定、切断までの一連の流れは [`examples/scenario-basic.sh`](../examples/scenario-basic.sh) で試せます。

## 11. 実装していないもの

- 板と気配。成行の約定価格は直近の終値で、板の厚みは反映しません。
- 信用取引と証拠金、逆指値などの注文種別、`post_only`、注文の有効期限、注文訂正。発注で `position_side`、`trigger_price`、`post_only: true` を指定すると、無視せずエラーを返します。
- 入出金、複数の口座
- リクエスト数によるレート制限、サーキットブレーカー
- PubNub での配信、`spot_order_invalidation`
- 一定時間遅らせる障害、ランダムに発生する障害、private stream の接続ごとの障害
- API キーの権限、IP アドレスの制限、複数のキー
- public REST API

## 12. 実 API との差と未確認の点

このモックは公開されている API ドキュメントをもとにした近似です。実 API の応答を確認して合わせた箇所と、推測で決めた箇所があり、どちらに当たるかは [`fidelity.md`](fidelity.md) に項目ごとに書いてあります。クライアントの設計に影響しやすい点は次のとおりです。

- 約定は、1 分足の高値・安値が指値に達したかどうかで決まります。板の順番や数量は考慮しません。1 分足による約定では、常に注文の残量すべてが約定します。部分約定を発生させるには、control の fill を使います。
- 手数料は単一の料率です。実 API の maker / taker の料率やキャンペーンは反映しません。
- `btc_jpy` 以外のペアの桁は仮の値です。
- 数値で送られ、桁からわずかに外れた数量や価格（倍精度の誤差を含む値）は、エラーにせず最も近い桁の値に寄せて受け付けます。実 API が同じ扱いをするかは確かめていません。
- private stream のメッセージは、順序どおり、重複なしで届きます。実 API は順序を保証しません。
- `REJECTED` になる条件、成行の価格の扱い、認証の失敗に返すコードなどは推測です。

実 API の挙動が分かっていない点は、[`fidelity.md`](fidelity.md) の各節に「未確認」として挙げています。

## 13. 版

`package.json` の `version` は `0.1.0` のまま更新していません。挙動を固定したいときは commit SHA を指定します（[`operations.md`](operations.md) の「版の指定」）。
