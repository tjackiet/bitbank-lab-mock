# `/_control/`

実験のための操作の口です。**bitbank API には存在しません。本番クライアントから叩かないでください。** 応答は bitbank 封筒ではなく素の JSON です。`BITBANK_MOCK_CONTROL=1` で起動したときだけ登録します。

細則の正は [`fidelity.md`](fidelity.md) です。各節の末尾に、対応する節の名前を書いてあります。

## 経路の一覧

| メソッド | パス | 動作 |
| --- | --- | --- |
| `POST` | `/_control/orders/:order_id/fill` | 指定注文を約定。`amount` 省略は残量全部、`price` 省略は指値 |
| `POST` | `/_control/orders/:order_id/reject` | 指定注文を `REJECTED` にする（`UNFILLED` / `INACTIVE` のときだけ。部分約定済みは 409）。拘束が外れ、private stream には `REJECTED` の `spot_order` が流れる |
| `POST` | `/_control/tick` | `{ pair, price }` または `{ pair, candle }` で人工の足を 1 本適用 |
| `POST` | `/_control/clock` | 時計（`lastTickAt`）を動かす。本文省略で現在時刻（仮想時計では 400）、`{ lastTickAt }` に ISO 文字列かエポックミリ秒、`{ advanceMs }` にいまの時計から進めるミリ秒（1 回で 24 時間まで）。注文・約定・残高は残る（`updatedAt` は書き込み時刻として動きます） |
| `POST` | `/_control/reset` | 状態を初期化（private stream の接続は close code `1012` で閉じ、保留中なら溜めたものを捨てて保留を解き、受け付けない状態も戻す） |
| `GET` | `/_control/state` | `PaperState` に、状態ファイルへの書き出しの状況（`persist`）と足の取得の状況（`candles`）を添えて返す（仮想時計のときは `clock: { mode: "virtual" }` も） |
| `POST` | `/_control/stream/hold` | private stream の保留を始める。以後の変化のメッセージは送らずに溜める（接続が 0 本でも溜める） |
| `GET` | `/_control/stream/held` | 保留の状況と、溜めたメッセージを溜めた順に番号（`seq`、1 から）付きで返す。新しい接続を受け付けているか（`accepting`）も返す |
| `POST` | `/_control/stream/release` | `{ order: [番号, ...] }` の順に、その時点で接続している全員へ送って保留を解く。`order` 省略は溜めた順にすべて。送るものがあるのに接続が 0 本なら 409（溜めたものは残る） |
| `POST` | `/_control/stream/disconnect` | private stream の接続をすべて close code `1001` で閉じ、閉じた数を `{ closed }` で返す（0 本でも 200）。状態・保留・溜めたものは残す |
| `POST` | `/_control/stream/refuse` | 新しい接続を受け付けない状態にする（`GET /_stream/private` が upgrade の前に 503 になる）。今の接続は閉じない |
| `POST` | `/_control/stream/accept` | 受け付ける状態に戻す |
| `POST` | `/_control/faults` | `{ method, path, kind, count?, status? }` で、互換ルートの「次の `count` 回（既定 1）の（メソッド, パス）」に故障を登録する。`kind` は `rate_limit`（429）/ `server_error`（5xx）/ `no_response`（応答不明）/ `server_error_after_apply`（状態を変えたうえで 5xx） |
| `GET` | `/_control/faults` | 登録した故障を登録した順に返す（`remaining` と `hits`。使い切った登録も残る） |
| `DELETE` | `/_control/faults/:id` | 1 件取り消す |
| `DELETE` | `/_control/faults` | すべて取り消す |

## アクセスの制限

無効時は 404。非ループバックはトークン（`BITBANK_MOCK_CONTROL_TOKEN` と `X-Control-Token` ヘッダ）が一致しない限り 403 です。**ループバックからはトークン無しで通る**ので、同一ホスト上の他プロセスからの誤操作は防げません。

接続元の判定には TCP の対向アドレスだけを使い、`X-Forwarded-For` は見ません（Fastify の `trustProxy` の設定に境界は左右されません。ただし判定を `request.ip` に変えると、`trustProxy` を有効にした瞬間にヘッダの詐称で迂回できるようになります）。`X-Control-Token` はヘッダ行がちょうど 1 本のときだけ受け付けます。

状態ファイルへの書き出しに失敗した後は、状態を変える口（`fill` / `reject` / `tick` / `clock` / `reset`）が 503 `PERSIST_DEGRADED` になります（`GET /_control/state` と、状態ファイルに書かない `stream/hold` / `stream/held` / `stream/release` / `stream/disconnect` / `stream/refuse` / `stream/accept` / `faults` は通ります。[`operations.md`](operations.md) の「書き出しに失敗したとき」節）。

認証ヘッダの検証を有効にしていても、`/_control/` は検証しません。

## private stream の保留・再送

**private stream の順序の入れ替わり・重複・欠落は、保留・再送で起こします。** hold してから変化を起こし、held で番号を確かめて、release の `order` に並べます。同じ番号を 2 度書けば重複、書かなかった番号は欠落です。たとえば指値を半分ずつ 2 回約定させる間を保留すれば、`FULLY_FILLED` の `spot_order` の後に `PARTIALLY_FILLED` の `spot_order` を届けられます。

```bash
curl -s -X POST localhost:14000/_control/stream/hold
# ……部分約定と全量約定を起こす……
curl -s localhost:14000/_control/stream/held          # messages[].seq と messages[].frame を見る
# 部分約定の spot_order が 1 番、全量約定の spot_order が 5 番だったなら、5 → 1 の順に送る（他は欠落）
curl -s -X POST localhost:14000/_control/stream/release -H 'content-type: application/json' -d '{"order":[5,1]}'
```

接続が 1 本も無いときの release は、溜めたものが誰にも届かずに消えないよう 409 `NO_STREAM_CLIENTS` で断ります（保留も溜めたものも残ります）。溜めたものを捨てたいときは `{"order":[]}` で release してください。

溜めるのは 10,000 通までです。超えた後の変化は溜めずに `overflowed` と `dropped`（落とした通数）を残し、以後の release は 409 で断ります（発注などの状態を変える要求は断りません）。抜け出すのは `POST /_control/reset` です。溜めたものはメモリにだけあり、再起動で消えます。

細則は [`fidelity.md`](fidelity.md) の「private stream の保留・再送」の節にあります。

## private stream の切断

**private stream の切断は、disconnect / refuse / accept で起こします。** reset と違って状態は残ります。**切ったまま繋がらない時間を作るときは、refuse を先に入れてから disconnect します**——逆の順だと、refuse を入れるまでの間に利用側が繋ぎ直せてしまいます。切っている間の変化は、保留していなければ誰にも届きません。後から届けたいときは、切る前に hold し、繋ぎ直してから release します。

```bash
curl -s -X POST localhost:14000/_control/stream/hold        # 切っている間の変化も溜める（後から届けないなら要らない）
curl -s -X POST localhost:14000/_control/stream/refuse      # 先に、新しい接続を 503 で断る状態にする
curl -s -X POST localhost:14000/_control/stream/disconnect  # 接続を 1001 で閉じる → {"closed":1}
# ……切れている間に約定・取消を起こす。互換ルートの照合（orders_info など）は通る……
curl -s -X POST localhost:14000/_control/stream/accept      # 受け付ける状態に戻す
# ……利用側が繋ぎ直す……
curl -s -X POST localhost:14000/_control/stream/release     # 切っていた間の変化を届ける
```

受け付けない状態はメモリにだけあり、`POST /_control/reset` と再起動で受け付ける状態に戻ります。WebSocket を張らずに curl だけで流せる部分（refuse・disconnect・切断中の 503・accept）は [`examples/scenario-plan-a.sh`](../examples/scenario-plan-a.sh) の後半にあります。

細則は [`fidelity.md`](fidelity.md) の「private stream の切断」の節にあります。

## REST の障害注入

**REST の 429・5xx・応答不明は、`/_control/faults` で起こします。** 互換ルートの（メソッド, パス）ごとに、次の何回にどの故障を起こすかを登録します。同じ（メソッド, パス）に複数登録すると、登録した順に使い切ります。乱数も時間も使わないので、同じシナリオは毎回同じ結果になります。

| `kind` | 状態 | 応答 |
| --- | --- | --- |
| `rate_limit` | 変えない | HTTP 429 + 封筒 `{"success":0,"data":{"code":10009}}` |
| `server_error` | 変えない | 5xx（`status`、既定 500）。本文は `Internal Server Error` のような素の文字列（`text/plain`） |
| `no_response` | **変える** | 応答を返さずに接続を切る（curl は `(52) Empty reply from server`） |
| `server_error_after_apply` | **変える** | `server_error` と同じ形の 5xx |

`no_response` と `server_error_after_apply` は、発注などをいつもどおり処理して（private stream の配信と状態ファイルへの書き出しまで済ませて）から、応答だけを落とすか 5xx に差し替えます。**利用側からは発注が通ったか分かりませんが、照合（`orders_info` など）と private stream には注文が現れます。**

```bash
# 次の発注を 2 回 429 で断り、3 回目は発注を通したうえで応答を落とす
curl -s -X POST localhost:14000/_control/faults -H 'content-type: application/json' \
  -d '{"method":"POST","path":"/v1/user/spot/order","kind":"rate_limit","count":2}'
curl -s -X POST localhost:14000/_control/faults -H 'content-type: application/json' \
  -d '{"method":"POST","path":"/v1/user/spot/order","kind":"no_response"}'
curl -s localhost:14000/_control/faults   # remaining と hits で、当たったかを確かめる
```

当てられるのは互換ルート（`/v1/user/...`。`GET /v1/user/subscribe` を含む）だけです。`/_control/` と `/_stream/private`、モックに無い（メソッド, パス）、知らないキーを含む登録は 400 で断ります（`INVALID_FAULT_TARGET` の応答の `targets` に当てられる一覧が出ます）。要求の中身には依らず、壊れた本文の要求にも当たります。登録はメモリにだけあり、`POST /_control/reset` で捨て、再起動で消えます。

回数を数えるレート制限は実装していないので、注入しない限り 429（`10009`）は返りません。

細則は [`fidelity.md`](fidelity.md) の「REST の障害注入」の節にあります。

## 足の取得の確認

**市場モード（`BITBANK_MOCK_FILL_MODE=market`）で足が取れているかは `GET /_control/state` の `candles` で確かめます。** 取得に失敗しても互換ルートは成功応答を返し続け、失敗した窓は取り直さないので、**約定が無いことだけからは「価格が注文に届いていない」と「足の取得に失敗している」を区別できません**。

- `lastError`: 直近の失敗。成功しても消えません
- `consecutiveFailures`: 連続失敗数。今まさに失敗し続けているか
- `lastSuccessAt`: いつまで足が取れていたか。`lastTickAt` と並べて読みます
- `fillMode`: `manual` なら `tick()` はそもそも取りに行きません

詳細は [`fidelity.md`](fidelity.md) の「足の取得の健全性」の節にあります。

## control の時計

`POST /_control/tick` が進める `lastTickAt`（control の時計）は、既定の実時刻モードでは、足の `timestamp` でも tick ごとの 60 秒の前進でも、実時刻より先へは 24 時間までしか動きません。超える要求は 400（`CANDLE_TOO_FAR_AHEAD` / `CLOCK_TOO_FAR_AHEAD`）で断り、状態は変えません。戻すのは `POST /_control/clock` です（`reset` と違って注文・約定・残高は残ります）。

詳細は [`fidelity.md`](fidelity.md) の「control の時計」の節にあります。

## 仮想時計

**注文・約定・取消の時刻そのものを動かしたいときは仮想時計を使います**（`BITBANK_MOCK_CLOCK=virtual`）。使えるのは `BITBANK_MOCK_CONTROL=1` かつ manual モードのときだけで、それ以外と同時に指定すると起動しません。空文字と未知の値は `real`（実時刻）として扱います。

既定の実時刻モードでは、互換ルートが記録する `ordered_at` / `canceled_at` と `/_control/` の fill の約定時刻は実時刻のままです。仮想時計では `lastTickAt` がそのまま「いまの時刻」になり、**自分では進みません**——`POST /_control/clock` の `{ advanceMs }`（ミリ秒単位）か `{ lastTickAt }`、`POST /_control/tick`（1 分足が閉じた時刻へ進む）でだけ動きます。1 回で進めるのは 24 時間までで、繰り返せば何日でも先へ行けます。既存の注文・約定・取消の時刻より前へは戻せません（戻したいときは `reset`。reset で時計は実時刻に戻ります）。時計は状態ファイルに残るので、再起動しても続きます。

```bash
BITBANK_MOCK_CONTROL=1 BITBANK_MOCK_CLOCK=virtual npm run dev
curl -s -X POST localhost:14000/_control/clock -H 'content-type: application/json' -d '{"lastTickAt":"2026-01-01T00:00:00.000Z"}'
# ……発注（ordered_at はちょうど 2026-01-01T00:00:00.000Z）……
curl -s -X POST localhost:14000/_control/clock -H 'content-type: application/json' -d '{"advanceMs":600000}'
# ……取消（canceled_at はちょうど 10 分後）……
```

成行だけは価格を実時刻の窓で取り、記録する時刻だけを仮想にします（約定価格はその仮想時刻の市場価格ではありません）。

細則は [`fidelity.md`](fidelity.md) の「仮想時計」の節にあります。
