# 受け取る前に確認してほしいこと（Plan A）

## 1. この文書は何か

**利用側がこのモックを実験環境として受け取る前に、目を通して合意しておきたい点の索引である。**
読む人は、このモックの上に自分たちの層を実装する実装担当と、その設計をレビューする人。
読む時期は、実装に入る前——ここで挙げた項目は、後から気づくと利用側のコードの書き直しになる。

判断してほしいのは次の 3 つ。

1. **推測で決めた挙動**（3 節）を、そのまま前提にしてよいか。実 API と違っていたときに困る箇所はどこか
2. **未確定として残した論点**（4 節）のうち、先に決めないと進めないものはあるか
3. **未実装・保証しない領域**（5 節）が、実験の範囲と衝突しないか

**この文書は挙動を説明しない。** 挙動の正は [`fidelity.md`](fidelity.md)（モック挙動の対応表）で、
ここはそこへの導線と、どこを見てほしいかの優先順だけを持つ。
説明を写すと必ず片方が古くなるので、意図的に写していない。

**このモックは bitbank 公式のテスト環境ではない。** 公開ドキュメントに準拠した近似で、動作保証はしない。
位置づけと免責は [`README.md`](../README.md) を見ること。

### この文書が互換を主張する範囲

**実装されている範囲と、互換を主張する範囲は同じではない。** [`README.md`](../README.md) の
「実装しているエンドポイント」と次節の表は**叩ける口の一覧**であって、そのすべてについて
「本物と同じに振る舞う」と言っているわけではない。**この文書が互換を主張するのは次の範囲に限る。**

| 軸 | 互換を主張する範囲 | 根拠を読む節（[`fidelity.md`](fidelity.md)） |
| --- | --- | --- |
| ペア | `btc_jpy` | [数量・価格の精度](fidelity.md#数量価格の精度)（桁を登録しているのはこのペアだけ） |
| 注文種別 | 指値（`limit`） | [指値の約定価格](fidelity.md#指値の約定価格) / [注文の固定フィールド](fidelity.md#注文の固定フィールド) |
| 応答の形 | 互換ルート（`/v1/user/...`）が返す封筒と、注文・資産オブジェクトのフィールド。桁は `btc_jpy` と jpy の残高で測った範囲まで（**jpy 以外の資産の桁と、負値の切り捨て方向は対象外**） | [注文オブジェクトの共通形](fidelity.md#注文オブジェクトの共通形) / [資産応答の固定フィールド](fidelity.md#資産応答の固定フィールド) / [残高の桁](fidelity.md#残高の桁) |
| 失敗の見え方 | **実 API で実測した入力**に対する error code と HTTP | [パラメータの型強制](fidelity.md#パラメータの型強制) / [絞り込みパラメータの不正値](fidelity.md#絞り込みパラメータの不正値) / [共通形式でない応答](fidelity.md#共通形式でない応答) / [ペアの実在性](fidelity.md#ペアの実在性) |

**それ以外は、実装されていても互換を主張しない。** 主なものは次のとおりで、いずれも「動かない」ではなく
**「本物と同じであることをこの文書が引き受けない」**という意味である。

- **約定がどう起きるか** — モックは板を持たず、足が価格に触れたかどうかで判定する。
  [`fidelity.md` の「指値の約定価格」](fidelity.md#指値の約定価格)
- **成行** — 受けて約定させるが、[`fidelity.md` の「成行注文の価格上限」](fidelity.md#成行注文の価格上限) と
  [`fidelity.md` の「サーキットブレーカー時の成行制限」](fidelity.md#サーキットブレーカー時の成行制限) は実装しない
- **`btc_jpy` 以外のペア** — 照会も発注も通るが、桁は `btc_jpy` の値を仮置きしている。
  [`fidelity.md` の「数量・価格の精度」](fidelity.md#数量価格の精度) / [`fidelity.md` の「ペアの実在性」](fidelity.md#ペアの実在性)
- **手数料と maker / taker** — 料率と符号は実 API と一致しない。**maker / taker の表示をどう決めるかは実 API を測っていない**（モックは注文種別だけで決め打つ）。
  [`fidelity.md` の「手数料」](fidelity.md#手数料) / [`fidelity.md` の「maker / taker 表示」](fidelity.md#maker--taker-表示) /
  [`fidelity.md` の「拘束額」](fidelity.md#拘束額)
- **`/_control/`** — bitbank API に無い実験用の口なので、比べる相手がいない。
  [`fidelity.md` の「`/_control/`」](fidelity.md#_control)
- **private stream** — 実装しているが、配信は PubNub でなく素の WebSocket で、**いつ届くかもモック固有**である。
  メッセージの中身は公式の形に寄せてあるが、公式が食い違っている箇所（`asset_update` のキー）と書いていない箇所
  （`executed_at`）は推測で決めた。[`fidelity.md` の「private stream」](fidelity.md#private-stream)から始まる一連の節
- **認証ヘッダの検証** — 既定では検証しない。`BITBANK_MOCK_API_KEY` と `BITBANK_MOCK_API_SECRET` で有効にでき、
  署名の組み立て方と時刻の窓は公式の記述どおりだが、**断るときの番号・順・HTTP ステータスは実測していない**。
  [`fidelity.md` の「認証」](fidelity.md#認証)
- **非目標に挙げたもの**（API キーの権限などの認証の一部・レート制限・注文訂正・障害注入など） — [`README.md`](../README.md) の
  「できないこと」と 5 節

**これはこのモックについての自己申告である。** 何をどこまで検証したかは上の各節が持つので、
範囲を自分で確かめたいときはそちらを読むこと。

## 2. このモックで何ができるか

実験環境として一般に求められる項目について、対応の有無と、根拠を読む場所。
**表に挙動は書かない**——「どう動くか」は右列の節で読む。

| 項目 | 対応 | 経路 | 根拠を読む節（[`fidelity.md`](fidelity.md)） |
| --- | --- | --- | --- |
| 注文の発行 | 対応 | `POST /v1/user/spot/order` | [注文の固定フィールド](fidelity.md#注文の固定フィールド) / [数量・価格の精度](fidelity.md#数量価格の精度) / [指値の約定価格](fidelity.md#指値の約定価格) |
| 注文の照会 | 対応 | `GET /v1/user/spot/order` / `POST /v1/user/spot/orders_info` / `GET /v1/user/spot/active_orders` | [注文照会](fidelity.md#注文照会) / [存在しない単一注文 ID](fidelity.md#存在しない単一注文-id) / [存在しない一括照会 ID](fidelity.md#存在しない一括照会-id) / [active_orders の絞り込み](fidelity.md#active_orders-の絞り込み) |
| 意図した約定を起こす手段 | 対応 | `POST /_control/orders/:order_id/fill` / `POST /_control/tick` | [`/_control/`](fidelity.md#_control) / [control の fill / tick 検証](fidelity.md#control-の-fill--tick-検証) / [control 時の自動約定](fidelity.md#control-時の自動約定) |
| 残高と拘束額の確認 | 対応 | `GET /v1/user/assets` | [拘束額](fidelity.md#拘束額) / [残高の桁](fidelity.md#残高の桁) / [手数料](fidelity.md#手数料) / [assets に出る資産](fidelity.md#assets-に出る資産) |
| 状態の再現性 | 対応 | `POST /_control/reset` と `BITBANK_MOCK_FILL_MODE=manual` | [control 時の自動約定](fidelity.md#control-時の自動約定) / [注文 ID](fidelity.md#注文-id) / [trade ID](fidelity.md#trade-id) |
| 時計の操作 | **一部** | `BITBANK_MOCK_CLOCK=virtual` で起動し、`POST /_control/clock` / `POST /_control/tick` | [仮想時計](fidelity.md#仮想時計) / [control の時計](fidelity.md#control-の時計) |
| 再起動をまたぐ永続化 | **一部** | 状態ファイル（`BITBANK_MOCK_STATE_PATH`） | [状態の永続化](fidelity.md#状態の永続化) / [壊れた状態ファイル](fidelity.md#壊れた状態ファイル) / [同一状態ファイルの多重起動](fidelity.md#同一状態ファイルの多重起動) |
| 失敗の見え方（error code と封筒） | **一部** | 互換ルートは封筒、`/_control/` は素の JSON | [エラーコード](fidelity.md#エラーコード) / [共通形式でない応答](fidelity.md#共通形式でない応答) / [配列の包み方](fidelity.md#配列の包み方) |
| 注文・約定・残高の変化の push 受信 | **一部** | `GET /_stream/private`（WebSocket）と `GET /v1/user/subscribe`。切断は `POST /_control/stream/disconnect` / `POST /_control/stream/refuse` / `POST /_control/stream/accept` | [private stream](fidelity.md#private-stream) / [private stream のメッセージ](fidelity.md#private-stream-のメッセージ) / [private stream の発火契機](fidelity.md#private-stream-の発火契機) / [private stream の切断](fidelity.md#private-stream-の切断) |
| push の順序の入れ替わり・重複・欠落を起こす手段 | 対応 | `POST /_control/stream/hold` / `GET /_control/stream/held` / `POST /_control/stream/release` | [private stream の順序](fidelity.md#private-stream-の順序) / [private stream の保留・再送](fidelity.md#private-stream-の保留再送) |
| 注文を `REJECTED` にする手段 | 対応 | `POST /_control/orders/:order_id/reject` | [注文状態](fidelity.md#注文状態) / [`/_control/`](fidelity.md#_control) / [private stream の注文ペイロード](fidelity.md#private-stream-の注文ペイロード) |
| REST の 429・5xx・応答不明を起こす手段 | **一部** | `POST /_control/faults` / `GET /_control/faults` / `DELETE /_control/faults/:id` / `DELETE /_control/faults` | [REST の障害注入](fidelity.md#rest-の障害注入) / [レート制限](fidelity.md#レート制限) |
| 署名（認証ヘッダ）の検証 | **一部** | `BITBANK_MOCK_API_KEY` と `BITBANK_MOCK_API_SECRET` を両方設定して起動 | [認証](fidelity.md#認証) |

「**一部**」と書いたものは、対応してはいるが**範囲に条件が付く**もの。条件そのものは上の節で読む。

- **時計の操作** — 注文・約定・取消の時刻を動かせるのは**仮想時計で起動したときだけ**（control 有効かつ
  manual モードに限る。既定の実時刻モードでは、互換ルートが記録する時刻は実時刻のまま）。仮想時計は自分では
  進まず、1 回で進める幅と、戻せる範囲（既存の記録より前へは戻せない）に条件がある。成行の価格は実時刻の窓で取る。
  条件は [`fidelity.md` の「仮想時計」](fidelity.md#仮想時計)、実時刻モードの上限と戻す手段は
  [`fidelity.md` の「control の時計」](fidelity.md#control-の時計)にある
- **再起動をまたぐ永続化** — **成功応答は書き込みの成功を意味しない。** 何が保証され、何が保証されないかと、
  書き込みが効いているかの確かめ方は [`fidelity.md` の「状態の永続化」](fidelity.md#状態の永続化)にある
- **失敗の見え方** — 実装済みのエンドポイントでも、**封筒に包まれない応答が返る経路がある**。
  どの経路がそうなるかは [`fidelity.md` の「共通形式でない応答」](fidelity.md#共通形式でない応答)にある
- **push 受信** — **PubNub ではなく素の WebSocket** で配信する。market モードでは誰かが互換ルートか `/_control/` の fill / tick を叩いたときにだけ
  約定とイベントが起き（互換ルートのうち `GET /v1/user/subscribe` は状態を読まないので例外で、叩いても約定は進まない）、`POST /_control/reset` は接続を閉じる。**モック自身は順序を入れ替えず、重複も欠落も起こさない**——起こすのは上の表の
  保留・再送（`/_control/stream/*`）で、指定したとおりにしか起きない（時間で遅らせる注入・乱数での注入は無い）。
  **切断も `/_control/` から起こしたときだけ**で、全接続をまとめて close code `1001` で閉じる（状態は残る）。新しい接続を断る間（refuse）は
  繋がらない。**切っている間の変化は、保留していなければ届かない**（接続ごとの切断と、close frame の無い切断は起こせない）。
  条件は [`fidelity.md` の「private stream の発火契機」](fidelity.md#private-stream-の発火契機)と
  [`fidelity.md` の「private stream と状態の初期化」](fidelity.md#private-stream-と状態の初期化)と
  [`fidelity.md` の「private stream の切断」](fidelity.md#private-stream-の切断)にある
- **REST の 429・5xx・応答不明** — 起きるのは **`/_control/faults` で登録したときだけ**で、「次の N 回の（メソッド, パス）」に
  指定したとおりにしか起きない（回数を数えるレート制限は無く、ポーリングが枠に収まっているかは確かめられない）。
  **5xx の本文と、実 API がいつ 5xx を返すかは推測**である。条件は
  [`fidelity.md` の「REST の障害注入」](fidelity.md#rest-の障害注入)にある
- **署名の検証** — **既定では検証しない**。有効にすると互換ルートだけを見て、`/_control/` と private stream は見ない。
  公式の 2 方式を受け、パスとクエリ・本文を生のまま比べるので、中継による書き換えを踏める。時刻の窓は実時刻で見る。
  **断るときの番号と HTTP 200 は推測**で、鍵は 1 組だけ（キーの権限・IP 制限は無い）。条件は
  [`fidelity.md` の「認証」](fidelity.md#認証)にある

### 実装しているエンドポイント

**一覧は [`README.md`](../README.md) の「実装しているエンドポイント」節が正**（互換ルートのメソッドとパス、
それぞれのパラメータ名）。`/_control/` の経路は [`control.md`](control.md) の「経路の一覧」節にある。
**ここでは写さない**——同じ表を 2 か所に置くと、片方だけが古くなる。数も写さない（同じ理由）。

注文を返す経路が同じ整形関数を共有することは
[`fidelity.md` の「注文オブジェクトの共通形」](fidelity.md#注文オブジェクトの共通形)にある。
**未登録のパスに何が返るかも契約の一部**なので、そこも上の「共通形式でない応答」で確認してほしい。

## 3. 確認してほしいこと（推測で決めた項目）

[`fidelity.md`](fidelity.md) の対応表は、**小節ごとに「推測」の行を持つ**。ここに全部は挙げない——
写せば対応表の複製になり、片方が古くなる。**どれが推測かはその行で読める**ので、
範囲を自分で確かめたいときは対応表を読むこと。

**選んだ基準**: 次のどれかに当たるもの、つまり**推測が外れていたときに利用側のコードを書き直すことになる**もの。

- (a) 応答の**形**（フィールドの有無・型・桁）を前提にした処理が壊れる
- (b) **error code による分岐**が変わる
- (c) **残高・拘束額の見積もり**が変わる
- (d) 実 API と**符号や向きが逆**になりうる

選から漏れたものは対応表の各小節を見てほしい。基準に当たらない推測（`/_control/` の設計判断など、
そもそも本番 API に存在しない口についてのもの）は、利用側の設計に影響しない。

### 残高と発注可能量の見積もり（基準 c・d）

- [拘束額](fidelity.md#拘束額) — 拘束額に手数料が乗る向きは、実 API を 1 回測った範囲でモックと一致して見えた。
  **推測として残るのは、その 1 回の観測をペアや注文種別へ広げることと、料率の側**
- [手数料](fidelity.md#手数料) — 単一の料率で計算する。**実 API はペア別・maker/taker 別で、指値では符号が逆になりうる**。
  残高の推移を手数料まで含めてモックと突き合わせる設計にしていないか確認してほしい
- [残高の桁](fidelity.md#残高の桁) — 切り捨てにしたのは 1 点の観測に基づく（その値は四捨五入を否定する）。
  **推測として残るのは jpy 以外の桁と、負値の切り捨て方向**

### error code による分岐（基準 b）

- [エラーコード](fidelity.md#エラーコード) — **公式と意味が違うコードがある。** どれかは節にある。
  利用側がコードの意味を公式 `errors.md` から引く設計だと、そこで食い違う
- [数量・価格の精度](fidelity.md#数量価格の精度) — 桁に収まらない数量・価格に返すコードの選択
- [一括取消の件数上限](fidelity.md#一括取消の件数上限) — `cancel_orders` の 30 件上限は公式に明記されているが、
  **超過に返すコード（`40015`）と「1 件も取り消さない」ことは推測である。**
  31 件以上を一度に投げる利用側は分割が必要になる。**`orders_info` には同じ上限が無い**（公式どおりの非対称）
- [ペアの実在性](fidelity.md#ペアの実在性) — **発注経路のコードは実測ではなく外挿である**（照会 4 経路は実測）。
  一覧に無いペアを発注に渡す経路があるなら、ここが効いてくる
- [ペアの実在性](fidelity.md#ペアの実在性) / [ペア](fidelity.md#ペア) — **発注停止の 18 ペアへの新規発注を `70017` で断る**
  （**改訂前は成功させていた**）。コードの選択は `errors.md` の意味からの推測で、停止ペアへの発注は未実測。
  **`_btc` の 15 ペアと `mkr_jpy` / `matic_jpy` / `rndr_jpy` へ発注する経路があるなら、成功しなくなる**
  （Plan A の `btc_jpy` は含まれない）。照会と既存注文の取消は従来どおり
- [パラメータの型強制](fidelity.md#パラメータの型強制) — id の型検査は実測で確定。**推測として残るのは一部の入力と、取消 2 経路**（未実測・挙動も変えていない）
- [絞り込みパラメータの不正値](fidelity.md#絞り込みパラメータの不正値) — **`trade_history` の一部のパラメータを実装しない判断**。
  公式ドキュメントと実 API が食い違っており、公式に寄せてある。**同じ要求でモックと実 API の結果が変わる**
- [同じ名前で複数来る値](fidelity.md#同じ名前で複数来る値) — **数値を取るパラメータについては実 API の挙動を測っていない**
  （id を同名 2 本送ったときだけ実 API で確かめてある）。同名パラメータを複数送る経路が無いか確認してほしい
- [認証](fidelity.md#認証) — **認証ヘッダの検証を有効にしたときだけ**効く。断るときの番号（`2000x` / `2003x` のどれを返すか）と
  HTTP 200 は、どちらも `errors.md` の意味と未登録パスでの 2 つの観測からの推測である。
  **認証の失敗を番号ごとに分岐せず系統で扱い、HTTP ステータスで見分けないこと**

### 応答の形とパーサ（基準 a）

- [共通形式でない応答](fidelity.md#共通形式でない応答) — **`success` キーを持たない応答が返り得る**。
  パーサが `success` の存在を前提にしていないか
- [注文の `canceled_at`](fidelity.md#注文の-canceled_at) — **照会経路で出すかどうかが推測。** 公式の記述では決め切れない（4 節も参照）。
  **取消の判定に `canceled_at` の有無を使わないこと**
- [`expire_at`](fidelity.md#expire_at) — 常に `null` を返す（4 節も参照）
- [assets に出る資産](fidelity.md#assets-に出る資産) — 返す資産の集合に公式の根拠が無い。
  **「応答に無い＝取扱が無い」と解釈しない**
- [資産応答の固定フィールド](fidelity.md#資産応答の固定フィールド) / [信用取引・逆指値の項目](fidelity.md#信用取引逆指値の項目) —
  値が固定のフィールドと、キー自体を出さないフィールドがある。**固定値を実際の値と解釈せず、未実装の印として扱う**
- [約定の固定フィールド](fidelity.md#約定の固定フィールド) — 一部のフィールドの文字列表記に桁を仮定しないこと
- [private stream の `asset_update` のキー](fidelity.md#private-stream-の-asset_update-のキー) — **公式の表と例でキーの綴りが食い違い、
  既定の camelCase は推測である。** 両方の綴りを受けるパーサにし、`BITBANK_MOCK_STREAM_ASSET_KEYS` で切り替えて確かめること
- [private stream の注文ペイロード](fidelity.md#private-stream-の注文ペイロード) — **公式の表が英日で 5 行食い違う**（どちらにも寄せず REST の扱いのまま）。
  約定の無い注文の `executed_at`（`0`）も推測。**成行の `spot_order_new` は `FULLY_FILLED` で届く**ので、新規の通知が `UNFILLED` で始まることを前提にしないこと

### 照合（Reconcile）の前提（基準 b）

- [存在しない単一注文 ID](fidelity.md#存在しない単一注文-id) / [存在しない一括照会 ID](fidelity.md#存在しない一括照会-id) —
  **単一照会と一括照会で、存在しない id の扱いが違う。** 一括は欠落として返るので、
  利用側は再照会の上限を持つ必要がある
- [取消済み・約定済みの取消](fidelity.md#取消済み約定済みの取消) — バッチの一部だけが成立する意味の部分成功は起きない。
  一方で応答の配列が要求より短くなる場合がある（理由はその節が列挙する）。**件数の一致で成否を判定せず、`order_id` の集合で照合すること**
- [maker / taker 表示](fidelity.md#maker--taker-表示) — **注文種別だけで決め打っていて、実 API の規則は未実測。**
  表示と手数料の計算も整合しない。**表示を手数料の符号の根拠にせず、実 API で同じ値になるとも前提にしないこと**

## 4. 未確定として残っているもの

[`fidelity.md`](fidelity.md) が「未確定」「要追加確認」と明記している論点のうち、**Plan A で実装している
挙動に関わるもの**を挙げる（未実装の領域に残る未確定は 5 節）。いずれも**挙動は変えていない**。
決めるには何が要るかを添える。

| 論点 | 何が決まっていないか | 決めるのに要るもの |
| --- | --- | --- |
| [`expire_at`](fidelity.md#expire_at) | 本モックが実装する種類の注文で、実 API が非 `null` を返すか | 実 API でその種類の注文 1 件の応答を確認する |
| [注文の `canceled_at`](fidelity.md#注文の-canceled_at) | 取消済み注文の**照会**で実 API が常に返すのか、取消の応答でだけ返すのか | 公式ドキュメントでは決め切れない（英語版と日本語版で型が食い違う）。実 API で取消済み注文を照会して確認する |
| [約定の固定フィールド](fidelity.md#約定の固定フィールド) | base 資産側の手数料の文字列に、実 API が固定桁を付けるか | 実 API の約定 1 件の応答を確認する |
| [共通形式でない応答](fidelity.md#共通形式でない応答) | 壊れた JSON 本文・内部エラーに実 API が何を返すか | 実 API の応答を確認する。**公式 `errors.md` からコードを決められないので、推測では封筒に包み直していない** |
| [絞り込みパラメータの不正値](fidelity.md#絞り込みパラメータの不正値) | 公式ドキュメントと実 API が食い違うとき、どちらを正とするか | **実 API 側の意味は実測で確定済み。** 残っているのは「どちらを正とするか」という**方針の判断**で、追加の観測では決まらない |
| [解釈できない時刻を持つ state](fidelity.md#解釈できない時刻を持つ-state) | 状態ファイルの読み込み時に時刻の妥当性まで検査して fail-closed にするか | モックの内部の判断。**不変量の前提を 1 つ増やす**ことになるので、その是非 |
| [不変量をどこで担保するか](fidelity.md#不変量をどこで担保するか)（「不変量 6 の許容差」） | 残高の検査に使う許容差の根拠 | 導出も出典も残っていない。**遷移関数だけを通って誤判定になる具体例が作れていない**ので、再現が要る |

上の表は「未確定」と明記されているものだけである。**これとは別に、対応表の各節に「未実測」という
留保が散っている**（実 API を 1 回しか観測していない、発注を伴うので測っていない、など）。
どこにあるかは各節の「根拠」「実 API との差異」を読むこと。

## 5. 未実装・保証しない領域

**一覧は [`README.md`](../README.md) の「できないこと」が正である。** ここでは重複させず、
読み方だけを書く。

- 非目標に挙がっているものは**意図的に実装していない**。バグではない
- 応答にフィールドが無いこと・値が固定であることも、多くは未実装の印である（3 節の「応答の形とパーサ」）
- 動作保証・互換性・継続提供をしないことと、本物の API キーを向けないことは
  [`README.md`](../README.md) の「免責事項」にある
- 個別の未実装項目の理由は、対応表の
  [認証](fidelity.md#認証)（キーの権限・IP 制限など、検証を有効にしても見ないもの） / [レート制限](fidelity.md#レート制限) / [注文訂正](fidelity.md#注文訂正) /
  [成行注文の価格上限](fidelity.md#成行注文の価格上限) / [private stream の順序](fidelity.md#private-stream-の順序)（時間で遅らせる注入・乱数での注入） /
  [private stream の `spot_order_invalidation`](fidelity.md#private-stream-の-spot_order_invalidation) の各節にある

## 6. 最初に流すシナリオ

[`examples/scenario-plan-a.sh`](../examples/scenario-plan-a.sh) を最初に流してほしい。
発注 → 拘束 → `/_control/` での約定 → 残高の変化までを、`curl` だけで端から端まで通す。
後半では private stream を切り（refuse → disconnect）、繋がらない間も発注と照合（`orders_info`）が通ることを見てから、
受け付ける状態に戻す（WebSocket の接続は張らないので、届くメッセージは見ない）。
**期待した状態に届かなければ終了コード 1 で止まる**ので、出力を目で読む前提になっていない。

前提:

- **`BITBANK_MOCK_CONTROL=1` でモックを起動しておく**（`/_control/` を叩くため。fill mode の既定も切り替わる）
- 叩き先の既定は `http://127.0.0.1:14000`。**別のポートで起動したときは `BITBANK_MOCK_URL`** を渡す
- 非ループバックから叩くときは `BITBANK_MOCK_CONTROL_TOKEN` も渡す
- 依存は `curl` だけ（JSON の取り出しは `sed` / `grep`）
- **先頭で状態を捨てる。** 取っておきたいシナリオがあるときは `BITBANK_MOCK_STATE_PATH` を分けること

所要時間の目安（この文書を書いた環境での実測。機械が動いている時間で、README を読む時間は含まない）:

| 手順 | 実測 |
| --- | --- |
| `git clone` | 約 1 秒 |
| `npm ci` | 約 3 秒 |
| 起動して listen まで | 約 5 秒 |
| `examples/scenario-plan-a.sh` を 1 回 | 1 秒未満 |
| clone からシナリオ完走まで | **約 40 秒** |

起動とポートの詳しい手順は [`operations.md`](operations.md) の「起動とポート」節にある。
**並列にシナリオを流すときは `BITBANK_MOCK_STATE_PATH` をシナリオごとに分けること**
（同じパスを 2 プロセスから使うと起動しない。
[`fidelity.md` の「同一状態ファイルの多重起動」](fidelity.md#同一状態ファイルの多重起動)）。

## 7. 版

[`fidelity.md`](fidelity.md) に書いてあるのは、同じコミットの挙動である。`v0.1.0` タグ（2026-09-11）の時点の挙動ではない。

`package.json` の `version` は `0.1.0` のまま更新していないので、版の判断には使わない。渡すとき・受け取るときは commit SHA を指定する（[`operations.md`](operations.md) の「どのリビジョンを渡すか」節）。
