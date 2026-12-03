# private stream

注文・約定・残高の変化を push で受け取るエンドポイントです。配信は PubNub ではなく WebSocket で、接続先は `ws://<host>:<port>/_stream/private`（互換ルートと同じアドレスとポート）です。PubNub SDK のままでは繋がりません。

どこまで実 API と同じか、どこを推測で決めたかは、[`fidelity.md`](fidelity.md) の「[private stream](fidelity.md#private-stream)」節から始まる一連の節に書いてあります。

## 繋ぎ方

```bash
# Node.js 22 以降（グローバルの WebSocket を使う）。Node.js 20 なら `ws` パッケージで同じことができます
node -e 'const ws = new WebSocket("ws://127.0.0.1:14000/_stream/private"); ws.onmessage = (e) => console.log(e.data)'
```

1 フレームに、実 API と同じ形の JSON が 1 つ届きます。

```json
{"message":{"method":"spot_order_new","params":[{"order_id":1,"pair":"btc_jpy","status":"UNFILLED","is_just_triggered":false,"...":"..."}]}}
```

## 届くメッセージ

| `method` | いつ届くか | 中身 |
| --- | --- | --- |
| `spot_order_new` | 注文が新しく現れたとき | 注文オブジェクト（REST の注文に `executed_at` と `is_just_triggered` を加えたもの） |
| `spot_order` | 既にある注文の状態が変わったとき（約定・取消・`/_control/` の reject） | 同上 |
| `spot_trade` | 約定したとき | `trade_history` と同じ約定オブジェクト |
| `asset_update` | 残高かロック額が変わったとき | 変わった資産 1 つ（キーは既定で camelCase。`BITBANK_MOCK_STREAM_ASSET_KEYS=snake` で snake_case） |

`spot_order_invalidation` は送りません（発生条件の「マッチングエンジン内の資産不足」がこのモックでは起こり得ないため）。

`asset_update` のキーの綴りは、`BITBANK_MOCK_STREAM_ASSET_KEYS` が `snake` のときだけ snake_case（`free_amount`）、それ以外は camelCase（`freeAmount`）です。切り替えられるのは、API ドキュメントの表と例が食い違っているためで、両方でパーサを試せるようにしてあります。

## 知っておいてほしい点

- 接続した時点の状態は送りません。接続の後の変化だけが届くので、接続してから REST で取り直して突き合わせてください
- `GET /v1/user/subscribe` の `pubnub_channel` / `pubnub_token` はダミーです。接続では見ません。期限切れも起きません
- いつ届くかはモック独自です。`manual` モードでは、互換ルートの発注・取消と `/_control/` の操作でだけ届きます。`market` モードでは、互換ルートへのリクエストがあったとき（照会でも）に約定とイベントが起きます（control を有効にしていれば `/_control/` の fill / tick でも起きます）。ただし `GET /v1/user/subscribe` だけは状態を読まないので、呼んでも約定は進みません。バックグラウンドで市場を監視してはいないので、リクエストが無ければ何も届きません
- HTTP の応答より先に届くことがあります。状態がメモリに反映された直後に送るためで、書き出しに失敗して `70001` を返した発注のイベントも流れます
- モックは順序を入れ替えません。重複も欠落もモックからは起こしません（実 API は順序を保証しません）。入れ替わり・重複・欠落は `/_control/stream/*` の保留・再送で意図して起こします（[`control.md`](control.md) の「private stream の保留・再送」節）。保留の後に繋いだ接続にも、release で、繋ぐ前の変化が届きます（接続の後の変化だけが届くことの例外です）
- クライアントから送ったものは読みません（1024 バイトを超えるメッセージは close code `1009` で閉じます。分割して送っても合計で判定します）。upgrade でない `GET /_stream/private` には `426` を返します（接続を受け付けない間は `503` が先です）
- 認証ヘッダの検証を有効にしていても、private stream の接続は検証しません
- `Origin` ヘッダがループバックでない接続（外部の Web ページからの接続）には `403` を返します。`Origin` を付けないクライアントと、`http://localhost:3000` のような手元のページからは接続できます

## 接続が切れるとき

どれも `/_control/` の操作で起きます（手順は [`control.md`](control.md) の「private stream の切断」節）。

- `POST /_control/reset` は接続を close code `1012` で閉じます。reset で注文 id が 1 から振り直されるためです。繋ぎ直して、手元に持っている注文の情報を REST で取り直してください。保留中なら溜めたものも捨て、保留を解きます。新しい接続を受け付けない状態（下の refuse）も戻します
- `POST /_control/stream/disconnect` は、状態を残したまま接続を close code `1001` で閉じます。注文も id も残るので、手元の注文の情報は捨てずに、REST で照合して差を埋めてください。切っている間の変化は、保留していなければ届きません（繋いだ後の変化だけが届きます）。後から届けたいときは、切る前に hold し、繋ぎ直してから release します
- `POST /_control/stream/refuse` の後は、新しい接続を HTTP `503`（`{"error":"STREAM_REFUSED"}`）で拒否します。upgrade の前に拒否するので繋がりません。`POST /_control/stream/accept` か reset で戻ります
