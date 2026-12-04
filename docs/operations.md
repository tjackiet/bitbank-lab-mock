# 起動と運用

起動の細部、約定のモード、認証ヘッダの検証、状態ファイルの扱い、MCP を通す確認、版の指定をまとめます。環境変数の一覧は [`README.md`](../README.md) の「環境変数」節です。

## 起動とポート

Node.js 20 以上。

```bash
npm ci
BITBANK_MOCK_CONTROL=1 npm run dev
```

既定は `http://127.0.0.1:14000` です（control 有効時。無効時は `0.0.0.0:14000`）。ポートは `BITBANK_MOCK_PORT` か、`serve` に続けた `--port` で指定します（`npm run dev -- serve --port 14001`）。`--port` だけを渡すと `unknown command: --port` で起動しません。引数の 1 つ目をサブコマンドとして読むためです。ポートは 1 から 65535 の 10 進の整数で、読めない値を指定すると起動しません（`14000` に置き換えて起動することはありません）。`serve` の後ろで読む引数は `--port <番号>` だけで、`--port=14001` の形やほかの引数を渡すと `unknown argument` で起動しません。両方を指定したときは `--port` を使います。

## 再現シナリオ

[`examples/scenario-basic.sh`](../examples/scenario-basic.sh) は、発注、残高のロック、control からの約定、残高の減少を順に実行し、後半で private stream の refuse、disconnect、切断中の発注と照合、accept を確かめます。

```bash
BITBANK_MOCK_CONTROL=1 npm run dev
# 別端末
./examples/scenario-basic.sh
```

`curl` だけで動きます（JSON の取り出しは `sed` / `grep`）。何度実行しても同じ値が出るよう、**先頭で `POST /_control/reset` を呼んで状態を初期化します。** 残しておきたい状態があるときは `BITBANK_MOCK_STATE_PATH` を分けてください。既定以外のポートで起動したときは、接続先を `BITBANK_MOCK_URL` で指定します。

## 約定のモード

約定の判定は `src/engine/` の約定エンジンが行います。板はなく、1 分足で判定します。発注以降に始まった足のうち、買いは安値が指値以下、売りは高値が指値以上になったものがあれば、残量全部を指値の価格で約定させます。足の入手元は `BITBANK_MOCK_FILL_MODE` で選びます。

- `market`: bitbank の公開 API の 1 分足を取得して約定させます。バックグラウンドで監視するのではなく、互換ルートへのリクエストを受けるたびに、前回からの足をまとめて判定します（`GET /v1/user/subscribe` だけは例外で、呼んでも約定は進みません）。判定するのは閉じた足だけなので、約定は指値に届いた足が閉じた後の最初のリクエストで起きます（発注から最短でも 1 分ほど掛かります）
- `manual`: 指値は自動では約定しません。`POST /_control/tick` で足を 1 本ずつ与えるか、`POST /_control/orders/:order_id/fill` で注文を指定して約定させます（数量を指定すれば部分約定）。市場の値動きに左右されず、同じシナリオを再現するためのモードです

既定は、`/_control/` を有効にしたとき（`BITBANK_MOCK_CONTROL=1`）が `manual`、無効なら `market` です。成行注文だけはモードによらず、bitbank の公開 API から直近の終値を取ってその場で全量約定させます（`manual` でも外部へ取得しに行きます）。終値が取れなかったとき（取得の失敗や、直近 5 分に足が無いとき）は `70001` を返し、注文は作りません。

市場モードで足が取れているかの確かめ方は [`control.md`](control.md) の「足の取得の確認」節にあります。

## 認証ヘッダの検証

既定では認証ヘッダを検証しません。どんなヘッダでも、無くても通ります。利用側のクライアントや、間に入る中継が付ける署名を本番の前に確かめたいときは、API キーとシークレットを両方渡して起動します。**ダミーの値を使ってください（本番の API キーとシークレットは渡さないでください）。**

```bash
BITBANK_MOCK_CONTROL=1 BITBANK_MOCK_API_KEY=dummy BITBANK_MOCK_API_SECRET=dummy npm run dev
```

起動時のログに `auth=on` が出れば有効です。片方だけ渡すと起動しません（検証なしで動いてしまうと、署名を確かめているつもりの実験が意味を失うためです）。空文字は未設定として扱います。署名は API ドキュメントのとおり、シークレットを鍵にした HMAC-SHA256 の 16 進文字列です。

```bash
# ACCESS-TIME-WINDOW 方式で GET /v1/user/assets を呼ぶ（API ドキュメントのサンプルと同じ組み立て方）
T="$(date +%s)000"; W=5000; P=/v1/user/assets
S="$(echo -n "$T$W$P" | openssl dgst -sha256 -hmac dummy | awk '{print $NF}')"
curl -s "localhost:14000$P" -H "ACCESS-KEY: dummy" -H "ACCESS-REQUEST-TIME: $T" \
  -H "ACCESS-TIME-WINDOW: $W" -H "ACCESS-SIGNATURE: $S"
```

- API ドキュメントにある 2 方式（ACCESS-TIME-WINDOW 方式と ACCESS-NONCE 方式）を受け付けます。署名は、リクエスト行のパスとクエリ、届いた本文のバイト列をそのまま使って比べます。中継がクエリを並べ替えたり本文の JSON を整形し直したりすると、意味が同じでも署名が合わなくなります
- 時刻の窓は実時刻で判定します（仮想時計で起動していても同じです）。ACCESS-NONCE 方式の nonce は増え続ける必要があり、`POST /_control/reset` でも戻りません
- 認証に失敗したときは、HTTP 200 と共通形式（`{ "success": 0, "data": { "code": … } }`）で返します（ヘッダが無い `20003`、キーが違う `20002`、署名が無い・合わない `20005`、時刻の窓の外 `20034` など）。どの失敗にどの番号を返すかは推測です
- 対象は互換ルート（`/v1/user/...`。`GET /v1/user/subscribe` を含む）だけで、`/_control/` と private stream は検証しません。認証に通らないリクエストには、`/_control/faults` で登録した障害も適用されず、回数も減りません
- ログには、失敗の理由とメソッドとパスだけが出ます（シークレット・署名・署名対象の文字列は出しません）

細かい規則は [`fidelity.md`](fidelity.md) の「認証」節にあります。

## 状態ファイル

状態ファイル（既定のファイル名は `state.json`）には、注文・約定・残高、ID の連番、時計の値をまとめて保存します。サーバは起動時にこのファイルを読み込み、前回の続きから再開します。場所は `BITBANK_MOCK_STATE_PATH`（既定は `~/.bitbank-mock/sessions/default/state.json`）です。

### 形式と移行

状態ファイルの形式は `version: 4` です。数量・価格・代金・手数料・残高は `"0.001"` のような 10 進の文字列で保存します（指数表記を使わず、小数 18 桁まで）。手で書くときは、これらを数値ではなく文字列で書いてください。

古い形式（v1〜v3）の状態ファイルは、読み込むときに v4 へ移行します。v3 までは数量を数値で持っていたので、各値をそのフィールドの桁へ四捨五入します（[`fidelity.md`](fidelity.md) の「v3 からの移行」節）。読み込んだだけではファイルを書き換えず、次に状態が変わったときに v4 で書き出します。v4 になったファイルは以前の版のモックでは読めないので、以前の版でも使うなら先に控えを取ってください。

### 起動時の検査

状態ファイルは起動時に検査します。次のどれかに当たると起動しません。自動修復も初期化もせず、ファイルはそのまま残します。

- JSON が壊れている
- スキーマに合わない
- [`fidelity.md`](fidelity.md) の「状態の不変量（PaperState v4）」のうち、単一の状態から判定できるもの（不変量 1〜3・5・6）を破っている
- 不変量の前提を破っている（注文 ID か trade ID が重複している、次に振る番号が既存の ID 以下、発注量が正でない、注文か約定の数量・価格・代金が上限 `1e15` を超えている）

エラーには、破れた不変量の番号と、その対象を特定する識別子が出ます（不変量 1〜3・5 は注文 ID、注文の無い trade は trade ID、不変量 6 は資産キー）。前提を破っているときは `paper state violates invariant preconditions: …` と出て、番号の代わりに前提の名前（`order-id` / `trade-id` / `order-seq` / `trade-seq` / `start-amount` / `quantity-limit`）が付きます。

```
Error: paper state violates invariants: 6 violation(s): 1: order 1 executedAmount=0.005 startAmount=0.001; 2: order 1 status=UNFILLED executedAmount=0.005; 5: order 1 trades=0 executedAmount=0.005; 5: order 1 tradeNotional=0 executedNotional=25000; 6: balance[jpy]=-500000 is negative; 6: locked[jpy]=-20024 exceeds balance=-500000
```

古い形式から移行した状態ファイルは扱いが違います。v1 / v2 から移行した結果は、不変量、発注量、上限を破っていても起動を止めず、warn を出します（`migrated paper state violates invariants: ...` / `migrated paper state violates invariant preconditions: ...`）。v3 から移行した結果は、不変量か上限を破っているときは warn を出して起動し、発注量が正でなければ起動しません。上限を破っていても、未約定の指値で価格か残量の代金が上限を超える注文があるときは、約定させられないので起動しません。注文 ID か trade ID の重複と、次に振る番号の不整合は、どの形式から移行した場合でも起動しません。移行した状態を v4 で書き出した後も、ファイルの `migratedFrom` に移行前の version が残り、次の起動も同じ扱いになります（違反が残っているあいだは、warn は起動のたびに出ます）。`POST /_control/reset` で作り直すと `migratedFrom` は消え、以後は v4 の規則で検査します。

### 書き出しに失敗したとき

書き出しに一度でも失敗すると、以後は状態を変えるリクエストをエラーにします。

- エラーになるもの: 発注、取消、`/_control/` の fill / reject / tick / clock / reset。互換ルートは共通形式の `70001`、`/_control/` は 503 `PERSIST_DEGRADED` を返します
- 通るもの: 照会（`GET order` / `orders_info` / `active_orders` / `trade_history` / `assets` / `GET /_control/state`）と、状態ファイルに書かない `/_control/stream/*`（private stream の保留・再送と切断）、`/_control/faults`（REST の障害注入）。失敗したシナリオを読み出せるようにするためです

復帰するには再起動します。ディスクを直す、`GET /_control/state` でシナリオを読み出す、再起動する、の順で進めてください。この状態の間は市場モードの自動約定も止まります（リクエストのたびにメモリ上の状態だけが進み、状態ファイルとの差が開くのを避けるためです）。

書き出しが成功しているかは `GET /_control/state` の `persist` で確かめられます（`consecutiveFailures > 0` なら失敗が続いています。`lastError` は成功しても消えないので、一度でも失敗したかが分かります）。失敗してもエラーにしない挙動にするには `BITBANK_MOCK_PERSIST_FAILURE=ignore` を設定してください。

### 二重起動の防止

同じ状態ファイルを 2 つのプロセスから使うことはできません。起動時にロックファイル `<状態ファイル>.lock` を作り、動いているプロセスのロックファイルがすでにあれば起動しません。並列にシナリオを実行するときは `BITBANK_MOCK_STATE_PATH` をシナリオごとに分けてください。

`SIGKILL` などでロックファイルが残った場合は、次の起動時に、そこに書かれた pid のプロセスが動いているかを調べ、動いていなければ作り直します。このときは手で消す必要はありません。コンテナの再起動などで、起動するプロセス自身がロックファイルと同じ pid になったときも、書かれたホスト名が同じなら作り直します。その pid を別のプロセスが使っているとき、pid は自分と同じでもホスト名が違うとき（コンテナを新しく作ったときなど）、pid を読み取れないときは起動しません。前のサーバが動いていないことを確かめてから、`<状態ファイル>.lock` を消してください。ロックファイルは二重起動を防ぐためのもので、競合を完全には防げません（2 つのプロセスが、残ったロックファイルを同時に作り直す余地があります。別のコンテナや別のホストのプロセスが動いているかも判定できません）。詳しくは [`fidelity.md`](fidelity.md) の「同一状態ファイルの多重起動」節を見てください。

## MCP からモックまでを通す確認

MCP サーバ [`tjackiet/bitbank-lab-mcp`](https://github.com/tjackiet/bitbank-lab-mcp) には、private API の接続先をこのモックへ向ける検証用の起動スクリプト（`lab/start.ts`）があります。[`examples/scenario-mcp-lab.mjs`](../examples/scenario-mcp-lab.mjs) は、そのスクリプトで MCP を起動して MCP のツールを呼び、MCP からモックまでの経路が通ることを確かめます。確かめるのは、確認を経た発注と取消、確認を拒否すると発注されないこと、部分約定、仮想時計の時刻、応答不明（`no_response`）、429 からの再試行、private stream です。

前提は次のとおりです。欠けていれば、確認を始める前に理由を表示して止まります（終了コード 2）。

- MCP の checkout を `66d9a69` 以降にして `npm ci` しておく。Node.js 22 以上が必要です（MCP も 22 以上を求め、スクリプトはグローバルの `WebSocket` を使います）
- モックを `BITBANK_MOCK_CONTROL=1 BITBANK_MOCK_CLOCK=virtual` で起動しておく

```bash
BITBANK_MOCK_CONTROL=1 BITBANK_MOCK_CLOCK=virtual npm run dev
# 別端末
MCP_LAB_DIR=<bitbank-lab-mcp の checkout> node examples/scenario-mcp-lab.mjs
```

全部通れば、確認の数を `N` として `N/N OK` と出て終了コード 0、NG があれば 1 です。`scenario-basic.sh` と同じく、**先頭で `POST /_control/reset` を呼んで状態を初期化します。**

- MCP の確認（elicitation）には、このスクリプトが人の代わりに自動で応答します。MCP は発注と取消の前に確認への応答を必須にしていて、応答するのはクライアント側の役目だからです。確認の扱いは MCP の [`lab/README.md`](https://github.com/tjackiet/bitbank-lab-mcp/blob/main/lab/README.md) に従います
- MCP に渡すキーとシークレットは `MCP_LAB_API_KEY` / `MCP_LAB_API_SECRET` で、既定はダミーの `lab-key` / `lab-secret` です。シェルの `BITBANK_API_KEY` / `BITBANK_API_SECRET` は読みません。本番に MCP を繋いでいると本番の鍵が入っていることがあるので、MCP には常にこの 2 つで上書きして渡します
- 認証ヘッダの検証まで通すときは、モックを同じ値で起動します（`BITBANK_MOCK_API_KEY=lab-key BITBANK_MOCK_API_SECRET=lab-secret` を追加する）。シークレットが違えば、項目 1 が「署名が無効です」で NG になり、注文を出さずにそこで止まります（終了コード 1）
- 接続先は `BITBANK_MOCK_URL` で変えられます（ループバックだけ。MCP の起動スクリプトもループバック以外を受け付けません）
- 判定は MCP の表示文言ではなく、MCP の `structuredContent` とモックの `GET /_control/state` で行います。MCP `66d9a69` の応答の形に依存するところは、スクリプトの冒頭に書いてあります

## 版の指定

`package.json` の `version` は `0.1.0` のまま更新していません。`v0.1.0` タグの後も挙動は変わっています。

- 挙動を固定したいときは commit SHA を指定します。`v0.1.0` の挙動は最新と違い、`main` は進むので、タグやブランチ名では同じ挙動を指せません
- 同じ SHA を `git checkout` すれば、挙動と [`fidelity.md`](fidelity.md) の記述がそろいます
