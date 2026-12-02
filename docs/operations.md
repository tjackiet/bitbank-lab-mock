# 起動と運用

起動の細部、約定のモード、認証ヘッダの検証、状態ファイルの扱い、MCP を通す確認、他の人へ渡すときのリビジョンの指定をまとめます。環境変数の一覧は [`README.md`](../README.md) の「環境変数」節です。

## 起動とポート

Node.js 20 以上。

```bash
npm ci
BITBANK_MOCK_CONTROL=1 npm run dev
```

既定は `http://127.0.0.1:14000`（control 有効時。無効時は `0.0.0.0:14000`）。ポートは `BITBANK_MOCK_PORT`、または `serve` に続けて `--port`（`npm run dev -- serve --port 14001`）。**`--port` だけを渡すと `unknown command: --port` で起動しません**——引数の 1 つ目はサブコマンドとして読むためです。ポートは 1 から 65535 の 10 進の整数で、**読めない値を指定すると起動しません**（`14000` へは落としません）。両方を指定したときは `--port` を使います。

## 再現シナリオ

[`examples/scenario-plan-a.sh`](../examples/scenario-plan-a.sh) は、発注 → 拘束 → control fill → 残高減 を流し、後半で private stream の refuse → disconnect → 切断中の発注と照合 → accept を確かめます。

```bash
BITBANK_MOCK_CONTROL=1 npm run dev
# 別端末
./examples/scenario-plan-a.sh
```

`curl` だけで動きます（JSON の取り出しは `sed` / `grep`）。**何度流しても同じ値が出るよう、先頭で `POST /_control/reset` を叩いて状態を捨てます。** 取っておきたいシナリオがあるときは `BITBANK_MOCK_STATE_PATH` を分けてください。既定以外のポートで起動したときは、叩き先を `BITBANK_MOCK_URL` で指定します。

## 約定のモード

約定の判定は `src/engine/` の約定エンジンが行います。**板は持たず、1 分足で判定します。** 発注以降に始まった足のうち、買いは安値が指値以下、売りは高値が指値以上になったものがあれば、残量全部を指値の価格で約定させます。足の入手元は `BITBANK_MOCK_FILL_MODE` で選びます。

- **`market`**: bitbank 公式 public API の 1 分足を取得して約定させます。裏で常時監視するのではなく、互換ルートへの要求を受けるたびに、前回からの足をまとめて確かめます。**判定するのは閉じた足だけ**なので、約定は指値に届いた足が閉じた後の最初の要求で起きます（発注から最短でも 1 分ほど掛かります）
- **`manual`**: 指値は自動では約定しません。`POST /_control/tick` で足を 1 本ずつ与えるか、`POST /_control/orders/:order_id/fill` で注文を指定して約定させます（数量を指定すれば部分約定）。市場の値動きに左右されず、同じシナリオを再現するためのモードです

既定は、`/_control/` を有効にしたとき（`BITBANK_MOCK_CONTROL=1`）が `manual`、無効なら `market` です。成行注文だけはモードによらず、公式 public API から直近の終値を取ってその場で全量約定させます（`manual` でも外へ取りに行きます）。終値が取れなかったとき（取得の失敗や、直近 5 分に足が無いとき）は `70001` で断り、注文は作りません。

市場モードで足が取れているかの確かめ方は [`control.md`](control.md) の「足の取得の確認」節にあります。

## 認証ヘッダの検証

既定では認証ヘッダを見ません。どんなヘッダでも、無くても通ります。利用側のクライアントや、間に入る中継が付ける署名を本番の前に確かめたいときは、API キーとシークレットを**両方**渡して起動します。**ダミーの値を使ってください**（本物の API キーとシークレットは渡さないでください）。

```bash
BITBANK_MOCK_CONTROL=1 BITBANK_MOCK_API_KEY=dummy BITBANK_MOCK_API_SECRET=dummy npm run dev
```

起動の行に `auth=on` が出れば効いています。**片方だけ渡すと起動しません**（黙って検証なしで動くと、署名を確かめているつもりの実験が素通りになるため）。空文字は未設定として扱います。署名は公式どおり、シークレットを鍵にした HMAC-SHA256 の 16 進です。

```bash
# ACCESS-TIME-WINDOW 方式で GET /v1/user/assets を叩く（公式のサンプルと同じ組み立て方）
T="$(date +%s)000"; W=5000; P=/v1/user/assets
S="$(echo -n "$T$W$P" | openssl dgst -sha256 -hmac dummy | awk '{print $NF}')"
curl -s "localhost:14000$P" -H "ACCESS-KEY: dummy" -H "ACCESS-REQUEST-TIME: $T" \
  -H "ACCESS-TIME-WINDOW: $W" -H "ACCESS-SIGNATURE: $S"
```

- **公式の 2 方式**（ACCESS-TIME-WINDOW 方式と ACCESS-NONCE 方式）を受けます。署名は**要求行のパスとクエリ、届いた本文のバイト列を生のまま**比べるので、中継がクエリを並べ替えたり本文の JSON を整形し直したりすると、意味が同じでも断られます
- 時刻の窓は**実時刻**で見ます（仮想時計で起動していても）。ACCESS-NONCE 方式の nonce は増え続ける必要があり、`POST /_control/reset` でも戻りません
- 断るときは HTTP 200 + 封筒です（ヘッダが無い `20003`、キーが違う `20002`、署名が無い・合わない `20005`、時刻の窓の外 `20034` など）。**どの失敗にどの番号を返すかは推測です**
- 対象は互換ルート（`/v1/user/...`。`GET /v1/user/subscribe` を含む）だけで、`/_control/` と private stream は検証しません。認証に通らない要求には、`/_control/faults` で登録した故障も当たらず、回数も減りません
- ログには断った理由とメソッドとパスだけが出ます（シークレット・署名・署名対象の文字列は出しません）

細則は [`fidelity.md`](fidelity.md) の「認証」の節にあります。

## 状態ファイル

状態（注文・約定・仮想残高）はファイルに書き出し、再起動後も引き継ぎます。場所は `BITBANK_MOCK_STATE_PATH`（既定は `~/.bitbank-mock/sessions/default/state.json`）です。

### 起動時の検査

状態ファイルは起動時に検査します。JSON が壊れている・スキーマに合わない場合に加えて、[`fidelity.md`](fidelity.md) の「状態の不変量（PaperState v3）」のうち単一の状態から判定できるもの（不変量 1〜3・5・6）を破っている場合も**起動しません**（自動修復も初期化もしません。ファイルはそのまま残します）。エラーには破れた不変量の番号と、その対象を特定する識別子が出ます（不変量 1〜3・5 は注文 ID、注文の無い trade は trade ID、不変量 6 は資産キー）。

```
Error: paper state violates invariants: 6 violation(s): 1: order 1 executedAmount=0.005 startAmount=0.001; 2: order 1 status=UNFILLED executedAmount=0.005; 5: order 1 trades=0 executedAmount=0.005; 5: order 1 tradeNotional=0 executedNotional=25000; 6: balance[jpy]=-500000 is negative; 6: locked[jpy]=-20024 exceeds balance=-500000
```

v1 / v2 の状態ファイルを v3 へ移行した結果が不変量を破っている場合だけは、起動を止めずに warn を出します（`migrated paper state violates invariants: ...`）。

### 書き出しに失敗したとき

**書き出しに一度でも失敗すると、以後は状態を変える要求を断ります**（v0.1.0 からの変更）。発注・取消・`/_control/` の fill / reject / tick / clock / reset は断り、照会（`GET order` / `orders_info` / `active_orders` / `trade_history` / `assets` / `GET /_control/state`）は今までどおり通します。状態ファイルに書かない `/_control/stream/*`（private stream の保留・再送と切断）と `/_control/faults`（REST の障害注入）も通します。失敗したシナリオを読み出せるようにするためです。断り方は互換ルートが封筒の `70001`、`/_control/` が 503 `PERSIST_DEGRADED` です。

**復帰は再起動です。** ディスクを直す → `GET /_control/state` でシナリオを読み出す → 再起動、の順で進めてください。劣化中は市場モードの自動約定も止まります（読むたびにメモリだけ進んで状態ファイルとの差が開くのを避けるため）。

書き込みが効いているかは `GET /_control/state` の `persist` で確かめられます（`consecutiveFailures > 0` なら今まさに失敗しています。`lastError` は成功しても消えないので、一度でも失敗したかが残ります）。v0.1.0 の挙動（何も断らない）に戻すには `BITBANK_MOCK_PERSIST_FAILURE=ignore` を設定してください。

### 二重起動のロック

**同じ状態ファイルを 2 プロセスから使うことはできません。** 起動時に `<状態ファイル>.lock` を取り、既に生きているプロセスが持っていれば起動しません（黙って壊れるのではなく、弾きます）。並列にシナリオを流すときは `BITBANK_MOCK_STATE_PATH` をシナリオごとに分けてください。

`SIGKILL` などでロックが残った場合は、次の起動が保持プロセスの生死を見て奪うので手で消す必要はありません。**ロックは二重起動を弾くためのもので、競合を防ぎ切るものではありません**（2 プロセスが同じ残存ロックを同時に奪いに行く窓が残っています）。詳しくは [`fidelity.md`](fidelity.md) の「同一状態ファイルの多重起動」の節を見てください。

## MCP からモックまでを通す確認

MCP サーバ [`tjackiet/bitbank-lab-mcp`](https://github.com/tjackiet/bitbank-lab-mcp) には、private API の接続先をこのモックへ向ける研究用の起動口（`lab/start.ts`）があります。[`examples/scenario-mcp-lab.mjs`](../examples/scenario-mcp-lab.mjs) はその起動口で MCP を起こして MCP のツールを呼び、MCP → モックの経路が通ることを確かめます。見るのは、確認を経た発注と取消、確認で断ると発注されないこと、部分約定、仮想時計の時刻、応答不明（`no_response`）、429 からの再試行、private stream の 12 項目です。

前提は 2 つです。欠けていれば、確認を始める前にわかる言葉で止まります（終了コード 2）。

- **MCP の checkout を `66d9a69` 以降にして `npm ci` しておく。** Node.js 22 以上が要ります（MCP も 22 以上を求め、スクリプトはグローバルの `WebSocket` を使います）
- **モックを `BITBANK_MOCK_CONTROL=1 BITBANK_MOCK_CLOCK=virtual` で起動しておく**

```bash
BITBANK_MOCK_CONTROL=1 BITBANK_MOCK_CLOCK=virtual npm run dev
# 別端末
MCP_LAB_DIR=<bitbank-lab-mcp の checkout> node examples/scenario-mcp-lab.mjs
```

全部通れば `12/12 OK` と出て終了コード 0、NG があれば 1 です。`scenario-plan-a.sh` と同じく、先頭で `POST /_control/reset` を叩いて状態を捨てます。

- **MCP の確認（elicitation）には、このスクリプトが人の代わりに自動で応えます。** MCP は発注と取消の前に確認への応答を必須にしていて、応えるのはクライアント側の役目だからです。確認の扱いの正は MCP の [`lab/README.md`](https://github.com/tjackiet/bitbank-lab-mcp/blob/main/lab/README.md) です
- MCP に渡すキーとシークレットは `MCP_LAB_API_KEY` / `MCP_LAB_API_SECRET` で、既定はダミーの `lab-key` / `lab-secret` です。**シェルの `BITBANK_API_KEY` / `BITBANK_API_SECRET` は読みません**——本番に MCP を繋いでいると本物の鍵が入っていることがあるので、MCP には常にこの 2 つで上書きして渡します
- 認証ヘッダの検証まで通すときは、モックを同じ値で起動します（`BITBANK_MOCK_API_KEY=lab-key BITBANK_MOCK_API_SECRET=lab-secret` を足す）。シークレットが違えば 1 が「署名が無効です」で NG になり、注文を出さずにそこで止まります（終了コード 1）
- 叩き先は `BITBANK_MOCK_URL` で変えられます（ループバックだけ。MCP の起動口もループバック以外を断ります）
- 判定は MCP の表示文言ではなく、MCP の `structuredContent` とモックの `GET /_control/state` で見ます。MCP `66d9a69` の応答の形に依存するところは、スクリプトの冒頭に書いてあります

## どのリビジョンを渡すか

**`package.json` の `version` は現在の挙動を表しません**（理由と扱いは [`plan-a-readiness.md`](plan-a-readiness.md) の「7. 版と改訂の所在」）。`v0.1.0` タグは実在しますが、**そこから挙動を変える改訂が入り続けています**。

- **渡すのは commit SHA です。** タグでもブランチ名でもありません（`v0.1.0` は現在の挙動と違い、`main` は動くので同じ名前が後から別の挙動を指します）
- **SHA は渡すチェックアウトそのものから取ります**——`git rev-parse HEAD`。最新の `main` を渡すなら**先に `git fetch origin main` してから** `git rev-parse origin/main`（remote-tracking ref は fetch するまで古いままなので、そうしないと渡した SHA と手元の内容がずれます）
- 受け取った側が同じ SHA を `git checkout` すれば、挙動と [`fidelity.md`](fidelity.md) の記述がそろいます（対応表が書き表すのは、いま読んでいるリビジョンの挙動です）
- **`v0.1.0` から何が変わったか**は [`fidelity.md` の「v0.1.0 からの改訂」](fidelity.md#v010-からの改訂) に索引があります

## Plan A とは

**Plan A** は [`plan-lab-mock.md`](plan-lab-mock.md) が定める**計画の段階名**で、リリースの版数ではありません。計画文書と `fidelity.md` に出てくる `R` と `Phase` の番号は、それぞれ計画側の要件番号と着手の順です。たとえば private stream は要件 `R4` にあたり、`Phase 5` として実装しました。README と、このディレクトリの手引き（`control.md`・`private-stream.md`・この文書）ではどちらの番号も使いません。
