# `/_control/`

実験のための操作用 API です。**bitbank API には存在しません。本番クライアントから呼ばないでください。** 応答は、互換ルートの共通形式（`{ "success": 1, "data": … }` / `{ "success": 0, "data": { "code": … } }`）ではなく、普通の JSON です。`BITBANK_MOCK_CONTROL=1` で起動したときだけ登録します。

細かい規則は [`fidelity.md`](fidelity.md) に従います。各節の末尾に、対応する節の名前を書いてあります。

## 経路の一覧

| メソッド | パス | 動作 |
| --- | --- | --- |
| `POST` | `/_control/orders/:order_id/fill` | 指定注文を約定。`amount` 省略は残量全部、`price` 省略は指値。本文は省略するか JSON のオブジェクトで送る（それ以外は 400 `INVALID_BODY`） |
| `POST` | `/_control/orders/:order_id/reject` | 指定注文を `REJECTED` にする（`UNFILLED` / `INACTIVE` のときだけ。部分約定済みは 409）。ロックが外れ、private stream には `REJECTED` の `spot_order` が流れる |
| `POST` | `/_control/tick` | `{ pair, price }` または `{ pair, candle }` で人工の足を 1 本適用 |
| `POST` | `/_control/clock` | 時計（`lastTickAt`）を動かす。本文省略で現在時刻（仮想時計では 400）、`{ lastTickAt }` にタイムゾーン（`Z` か `±hh:mm`）付きの ISO 文字列かエポックミリ秒、`{ advanceMs }` に現在の時計から進めるミリ秒（1 回で 24 時間まで）。注文・約定・残高は残る（`updatedAt` は書き込み時刻として動きます） |
| `POST` | `/_control/reset` | 状態を初期化。本文は省略するか `{ initialJpy?, balances? }`（`balances` は資産名から数量への対応）。値は 0 以上 `1e15` 以下の数値か 10 進表記の文字列で、円は小数 8 桁、他の資産は小数 10 桁まで（数値で送られ、桁からわずかに外れた値は最も近い桁の値に寄せる。文字列は寄せない）。合わない本文には 400 `INVALID_BALANCES`（private stream の接続は close code `1012` で閉じ、保留中なら溜めたものを捨てて保留を解き、接続を受け付けない状態も戻す） |
| `GET` | `/_control/state` | `PaperState`（`version: 4`。数量・価格・残高は `"0.001"` のような 10 進の文字列）に、状態ファイルへの書き出しの状況（`persist`）と足の取得の状況（`candles`）を添えて返す（仮想時計のときは `clock: { mode: "virtual" }` も） |
| `POST` | `/_control/stream/hold` | private stream の保留を始める。以後の変化のメッセージは送らずに溜める（接続が 0 本でも溜める） |
| `GET` | `/_control/stream/held` | 保留の状況と、溜めたメッセージを溜めた順に番号（`seq`、1 から）付きで返す。新しい接続を受け付けているか（`accepting`）も返す |
| `POST` | `/_control/stream/release` | `{ order: [番号, ...] }` の順に、その時点で接続している全員へ送って保留を解く。`order` 省略は溜めた順にすべて。送るものがあるのに接続が 0 本なら 409（溜めたものは残る） |
| `POST` | `/_control/stream/disconnect` | private stream の接続をすべて close code `1001` で閉じ、閉じた数を `{ closed }` で返す（0 本でも 200）。状態・保留・溜めたものは残す |
| `POST` | `/_control/stream/refuse` | 新しい接続を受け付けない状態にする（`GET /_stream/private` が upgrade の前に 503 になる）。接続中のものは閉じない |
| `POST` | `/_control/stream/accept` | 受け付ける状態に戻す |
| `POST` | `/_control/faults` | `{ method, path, kind, count?, status? }` で、互換ルートの（メソッド, パス）への次の `count` 回（既定 1）のリクエストに障害を登録する。`kind` は `rate_limit`（429）/ `server_error`（5xx）/ `no_response`（応答不明）/ `server_error_after_apply`（状態を変えたうえで 5xx） |
| `GET` | `/_control/faults` | 登録した障害を登録した順に返す（`remaining` と `hits`。使い切った登録も残る） |
| `DELETE` | `/_control/faults/:id` | 1 件取り消す |
| `DELETE` | `/_control/faults` | すべて取り消す |

## アクセスの制限

無効時は 404 です。手元からのリクエストはトークンなしで通ります。それ以外は、トークン（`BITBANK_MOCK_CONTROL_TOKEN` と `X-Control-Token` ヘッダ）が一致しない限り 403 です。手元からのリクエストはトークンなしで通るので、同じホスト上の他のプロセスからの誤操作は防げません。

手元からのリクエストとは、接続元がループバックで、`Host` ヘッダが `localhost` / `127.0.0.1` / `[::1]` のどれかで、`Origin` ヘッダが無いかループバックのページ（`http://localhost:3000` など）のものです。`curl` や各言語の HTTP クライアントで `http://127.0.0.1:14000` に接続する使い方は、これに当たります。`Host` と `Origin` を見るのは、同じ PC のブラウザで開いた外部の Web ページからの操作を通さないためです。`127.0.0.1` に別のホスト名を割り当てて接続するときは、トークンを付けてください。

接続元の判定には TCP の接続元アドレスだけを使い、`X-Forwarded-For` は見ません。`X-Control-Token` はヘッダ行がちょうど 1 本のときだけ受け付けます。

状態ファイルへの書き出しに失敗した後は、状態を変える操作（`fill` / `reject` / `tick` / `clock` / `reset`）が 503 `PERSIST_DEGRADED` になります。これは既定の `BITBANK_MOCK_PERSIST_FAILURE=degrade` の挙動で、`ignore` では 503 にしません（`GET /_control/state` と、状態ファイルに書かない `stream/hold` / `stream/held` / `stream/release` / `stream/disconnect` / `stream/refuse` / `stream/accept` / `faults` は通ります。[`operations.md`](operations.md) の「書き出しに失敗したとき」節）。

認証ヘッダの検証を有効にしていても、`/_control/` は検証しません。

## private stream の保留・再送

private stream の順序の入れ替わり・重複・欠落は、保留・再送で起こします。hold してから変化を起こし、held で番号を確かめて、release の `order` に並べます。同じ番号を 2 度書けば重複、書かなかった番号は欠落です。たとえば指値を半分ずつ 2 回約定させる間を保留すれば、`FULLY_FILLED` の `spot_order` の後に `PARTIALLY_FILLED` の `spot_order` を届けられます。

```bash
curl -s -X POST localhost:14000/_control/stream/hold
# ……部分約定と全量約定を起こす……
curl -s localhost:14000/_control/stream/held          # messages[].seq と messages[].frame を見る
# 部分約定の spot_order が 1 番、全量約定の spot_order が 5 番だったなら、5 → 1 の順に送る（他は欠落）
curl -s -X POST localhost:14000/_control/stream/release -H 'content-type: application/json' -d '{"order":[5,1]}'
```

接続が 1 本も無いときに、送るメッセージが 1 通以上ある release は 409 `NO_STREAM_CLIENTS` を返します。溜めたものが誰にも届かずに消えるのを防ぐためで、保留も溜めたものも残ります。溜めたものを捨てたいときは `{"order":[]}` で release してください。送るメッセージが無いので、接続が無くても成功し、保留を解除します。ただし、溜めた数が上限を超えた後は、どの release も 409 `STREAM_HOLD_OVERFLOWED` になります（次の段落）。

溜められるのは 10,000 通までです。超えた後の変化は溜めずに、`overflowed` と `dropped`（捨てた通数）を記録し、以後の release は 409 を返します（発注などの状態を変えるリクエストはエラーにしません）。この状態から戻すには `POST /_control/reset` を使います。溜めたものはメモリにだけあり、再起動で消えます。

細かい規則は [`fidelity.md`](fidelity.md) の「private stream の保留・再送」節にあります。

## private stream の切断

private stream の切断は、disconnect / refuse / accept で起こします。reset と違って状態は残ります。切ったまま繋がらない時間を作るときは、refuse を先に実行してから disconnect します。逆の順だと、refuse を実行するまでの間に利用側が繋ぎ直せてしまいます。切っている間の変化は、保留していなければ誰にも届きません。後から届けたいときは、切る前に hold し、繋ぎ直してから release します。

```bash
curl -s -X POST localhost:14000/_control/stream/hold        # 切っている間の変化も溜める（後から届けないなら要らない）
curl -s -X POST localhost:14000/_control/stream/refuse      # 先に、新しい接続を 503 で拒否する状態にする
curl -s -X POST localhost:14000/_control/stream/disconnect  # 接続を 1001 で閉じる → {"closed":1}
# ……切れている間に約定・取消を起こす。互換ルートの照合（orders_info など）は通る……
curl -s -X POST localhost:14000/_control/stream/accept      # 受け付ける状態に戻す
# ……利用側が繋ぎ直す……
curl -s -X POST localhost:14000/_control/stream/release     # 切っていた間の変化を届ける
```

接続を受け付けない状態はメモリにだけあり、`POST /_control/reset` と再起動で受け付ける状態に戻ります。WebSocket を張らずに curl だけで実行できる部分（refuse・disconnect・切断中の 503・accept）は [`examples/scenario-basic.sh`](../examples/scenario-basic.sh) の後半にあります。

細かい規則は [`fidelity.md`](fidelity.md) の「private stream の切断」節にあります。

## REST の障害注入

REST の 429・5xx・応答不明は、`/_control/faults` で起こします。互換ルートの（メソッド, パス）ごとに、次の何回にどの障害を起こすかを登録します。同じ（メソッド, パス）に複数登録すると、登録した順に使い切ります。乱数も時間も使わないので、同じシナリオは毎回同じ結果になります。

| `kind` | 状態 | 応答 |
| --- | --- | --- |
| `rate_limit` | 変えない | HTTP 429 と共通形式の `{"success":0,"data":{"code":10009}}` |
| `server_error` | 変えない | 5xx（`status`、既定 500）。本文は `Internal Server Error` のような JSON でない文字列（`text/plain`） |
| `no_response` | 変える | 応答を返さずに接続を切る（curl は `(52) Empty reply from server`） |
| `server_error_after_apply` | 変える | `server_error` と同じ形の 5xx |

`no_response` と `server_error_after_apply` は、発注などを通常どおり処理して（private stream の配信と状態ファイルへの書き出しまで済ませて）から、応答だけを返さないか 5xx に差し替えます。利用側からは発注が通ったか分かりませんが、照合（`orders_info` など）と private stream には注文が現れます。

```bash
# 次の発注 2 回に 429 を返し、3 回目は発注を処理したうえで応答を返さない
curl -s -X POST localhost:14000/_control/faults -H 'content-type: application/json' \
  -d '{"method":"POST","path":"/v1/user/spot/order","kind":"rate_limit","count":2}'
curl -s -X POST localhost:14000/_control/faults -H 'content-type: application/json' \
  -d '{"method":"POST","path":"/v1/user/spot/order","kind":"no_response"}'
curl -s localhost:14000/_control/faults   # remaining と hits で、適用されたかを確かめる
```

登録できるのは互換ルート（`/v1/user/...`。`GET /v1/user/subscribe` を含む）だけです。`/_control/` と `/_stream/private`、モックに無い（メソッド, パス）、未知のキーを含む登録には 400 を返します（`INVALID_FAULT_TARGET` の応答の `targets` に、登録できる一覧が出ます）。障害はリクエストの中身に関係なく適用され、壊れた本文のリクエストにも適用されます。登録はメモリにだけあり、`POST /_control/reset` と再起動で消えます。

回数を数えるレート制限は実装していないので、注入しない限り 429（`10009`）は返りません。

細かい規則は [`fidelity.md`](fidelity.md) の「REST の障害注入」節にあります。

## 足の取得の確認

市場モード（`BITBANK_MOCK_FILL_MODE=market`）で足が取れているかは、`GET /_control/state` の `candles` で確かめます。取得に失敗しても互換ルートは成功応答を返し続け、失敗した窓は取り直しません。そのため、約定が無いことだけからは、価格が注文に届いていないのか、足の取得に失敗しているのかを区別できません。

- `lastError`: 直近の失敗。成功しても消えません
- `consecutiveFailures`: 連続失敗数。失敗が続いているかが分かります
- `lastSuccessAt`: いつまで足が取れていたか。`lastTickAt` と並べて読みます
- `fillMode`: `manual` なら足を取得しません

詳細は [`fidelity.md`](fidelity.md) の「足の取得の健全性」節にあります。

## control の時計

`POST /_control/tick` が進める `lastTickAt`（control の時計）は、既定の実時刻モードでは、足の `timestamp` でも tick ごとの 60 秒の前進でも、実時刻より先へは 24 時間までしか動きません。超えるリクエストには 400（`CANDLE_TOO_FAR_AHEAD` / `CLOCK_TOO_FAR_AHEAD`）を返し、状態は変えません。戻すのは `POST /_control/clock` です（`reset` と違って注文・約定・残高は残ります）。

詳細は [`fidelity.md`](fidelity.md) の「control の時計」節にあります。

## 仮想時計

注文・約定・取消の時刻そのものを動かしたいときは、仮想時計を使います（`BITBANK_MOCK_CLOCK=virtual`）。使えるのは `BITBANK_MOCK_CONTROL=1` かつ manual モードのときだけで、それ以外と同時に指定すると起動しません。空文字と未知の値は `real`（実時刻）として扱います。

既定の実時刻モードでは、互換ルートが記録する `ordered_at` / `canceled_at` と `/_control/` の fill の約定時刻は実時刻のままです。仮想時計では `lastTickAt` がそのまま現在時刻になり、自動では進みません。動かせるのは、`POST /_control/clock` の `{ advanceMs }`（ミリ秒単位）か `{ lastTickAt }`、`POST /_control/tick`（1 分足が閉じた時刻へ進む）だけです。1 回で進めるのは 24 時間までで、繰り返せば何日でも先へ進められます。既存の注文・約定・取消の時刻より前へは戻せません（戻したいときは `reset`。reset で時計は実時刻に戻ります）。時計は状態ファイルに残るので、再起動しても続きます。

```bash
BITBANK_MOCK_CONTROL=1 BITBANK_MOCK_CLOCK=virtual npm run dev
curl -s -X POST localhost:14000/_control/clock -H 'content-type: application/json' -d '{"lastTickAt":"2026-01-01T00:00:00.000Z"}'
# ……発注（ordered_at はちょうど 2026-01-01T00:00:00.000Z）……
curl -s -X POST localhost:14000/_control/clock -H 'content-type: application/json' -d '{"advanceMs":600000}'
# ……取消（canceled_at はちょうど 10 分後）……
```

成行だけは価格を実時刻の窓で取り、記録する時刻だけを仮想にします（約定価格はその仮想時刻の市場価格ではありません）。

細かい規則は [`fidelity.md`](fidelity.md) の「仮想時計」節にあります。
