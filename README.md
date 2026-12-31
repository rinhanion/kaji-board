# 今日の家事ボード

家族で共有する「今日の家事」チェックボード。スマホ第一、ログインなし(家族の合言葉だけ)。
Cloudflare Workers + D1 + Cron Triggers で、無料枠の範囲で動く。

## できること

- 毎日の家事にチェックを入れる(カード全体をタップ)。終わったものは薄くなって下へ移る
- だれがやったかを自動で記録する(端末ごとに最初の 1 回だけ「私は○○」を選ぶ)
- カードを長押しすると「だれがやった?」が開き、ほかの人の名前や、何人かの名前で完了にできる(代理で完了・一緒にやった)。完了済みのカードなら、やった人を付け替えられる
- チェック直後の 5 秒間は「元に戻す」が出る。終わったカードをもう一度タップしても戻せる
- 右下の ＋ で「今日だけのタスク」を追加する
- 日付の横の ‹ › で 7 日前までさかのぼれる。付け忘れたチェックを、あとから付け外しできる(その日が終わってから付けたものは「あとから記録」と出る)
- 毎朝 4:00(JST)に自動リセット: 毎日の家事はチェックを外し、今日だけのタスクは消す
- 家族ごとに色が付き、ボードのやった人と集計で見分けられる。色は設定の「家族」で 6 色から選ぶ
- 完了した家事に、やった人以外が「ありがとう」を送れる(1 つの家事に 1 人 1 回。もう一度タップで外す。過去の日にも付けられる)
- 家事 1 回と、もらった「ありがとう」1 つで 1 ポイントたまる。自分の使えるポイントは右上の名前の下に小さく出て、タップで「ごほうび」のページへ行く。ポイントは「ごほうび」のページで、1 ポイント = 10 円(設定で変えられる)として、ご飯のときに使える。使った記録は残り、まちがえたら取り消せる
- 進み具合の下の「買い物メモ」に、欲しいもの・切れたものを書いておける(だれでも書ける。まだ買っていない品の中で、同じ品名は 1 つまで・50 件まで)。欄をタップするとシートが開き、買ったら ○ をタップ(長押しで、買った人を選べる)。まだ買っていない品は × で消すまで残り、買った品は次の朝 4:00 に一覧から消える。過去の日を見ている間は隠れる
- 設定の「集計を見る」で、昨日までの記録を集計して見られる(7 日・30 日・ぜんぶ)。完了の割合、日ごと(長い期間は月ごと)の完了、だれが何回やったか・分担の数(一緒にやった家事を人数で分けた数)、毎日の家事ごとの完了の割合とやった人
- 設定の「ありがとう通信を読む」(集計のページの上にもある)で、ひと月ごとの「ありがとう通信 ◯月号」を読める。開くと前の月の号が出て、‹ › と「これまでの号を見る」で、記録のある最初の月から今月(途中)まで読み返せる。みんなで終わらせた家事の数、一人ずつのカード(やった回数とよくやった家事。家族の並び順で、その月にやった人だけ)、うまくいっていること(いちばん終わった曜日)、次にみんなで挑戦したいこと(残りやすい曜日・実施日の少ない毎日の家事・ありがとうの回数)。人どうしを比べたり、順位を付けたりはしない。号は保存せず、開くたびに記録から数える
- 月が変わると、ボードに「ありがとう通信 ◯月号ができました」のお知らせが出る(家族の名前や数は出さない)。「読む」で号が開き、× で閉じる。その号を開くか閉じると、その端末ではもう出ない(次の月にまた出る)。過去の日を見ている間は出ない
- 設定の「毎日の家事」で、家事ごとに担当を 1 人決められる(「担当」ボタンからシートで選ぶ。「なし」で外す)。ボードのカードに「担当 (名前)」、自分の担当には「あなたの担当」と出る。担当は目印で、だれがやってもよく、ポイントはやった人に入る。今日だけのタスクには付けない
- 右上の設定ボタンから、毎日の家事の追加・名前変更・削除・並べ替え、家族の名前と色の変更・削除
- 他の家族の操作は 20 秒ごと(と、アプリを開き直したとき)に反映
- ホーム画面に追加できる(PWA)。ダークモード対応

## しくみ

| 部分 | 中身 |
| --- | --- |
| 画面 | `public/`(素の HTML・CSS・JS)。Workers の静的アセットとして配信 |
| API | `src/index.ts`(Hono)。`/api/*` だけ Worker が受ける |
| データ | D1。`migrations/` |
| リセット | Cron `0 19 * * *`(UTC 19:00 = JST 4:00) |

- **合言葉**: Worker のシークレット `FAMILY_PASSPHRASE`。正しい合言葉を入れた端末には、合言葉を鍵にした HMAC を Cookie(HttpOnly、約 400 日)で渡す。合言葉を変えると全端末で入力し直しになる。全角・半角や前後の空白の違いは同じとみなす
- **だれか**: 選んだ名前は端末の localStorage に保存する。ありがとう通信のお知らせを開いた・閉じた号の月(`kaji_letter_seen`)も、端末の localStorage に覚える(家族ごとには覚えない)
- **過去の記録**: リセットの直前に、その日の家事を `history` テーブルへ、やった人(何人でも)を `history_doers` テーブルへ、「ありがとう」を `history_thanks` テーブルへ写す。画面で見られるのは 7 日前までだが、あとで分析できるように消さずに残す。家事や家族を消しても記録は残る(名前も写してある)。完了にした毎日の家事をその日のうちに消すときは、消す前に写すので、その日の記録とポイントは残る(未完了の家事と、今日だけのタスクは写さずに消す)
- **ポイント**: ためたポイントは保存せず、やった人(`task_doers` / `history_doers`)と「ありがとう」(`task_thanks` / `history_thanks`)の記録から毎回数える。今までの記録も、今日の分も入る。保存するのは、使った記録(`point_uses`)だけ。使えるポイント = ためたポイント − 使ったポイント(取り消した分は除く)。使ったあとにチェックを外すと、マイナスになることがある
- **買い物メモ**: `shopping_items` テーブル。まだ買っていない品は、リセットでは消さず × で消すまで残す。買った品は、買った日の家事の日付(`bought_date`)を持ち、画面には今日の分だけ見せる(4:00 を過ぎると Cron やリセットを待たずに見えなくなる)。買った行は消さずにためる(あとで分析できるように)。書いた人・買った人は名前も写してあり、家族を消しても記録は残る。ポイントにはならない
- **担当**: `tasks.owner_id`(毎日の家事だけ、家族 0〜1 人)。家事についている決まりなので、リセットでは外さず、記録(`history`)にも写さない。家族を消すと外れる(`ON DELETE SET NULL`)
- **リセット**: 「家事の日付」(JST 4:00 区切り)を D1 に持っておき、日付が変わっていたら Cron か、その日最初のアクセスでリセットする。Cron が動かなかった日でもずれない。記録に写す・チェックを外す・日付を進めるは 1 つのトランザクションで行い、途中で失敗したら何も変えずに、次のアクセスでやり直す

## セットアップ(ローカル)

Node.js 22.13 以上が必要。

```sh
npm install
cp .dev.vars.example .dev.vars   # 中の合言葉を好きなものに変える
npm run db:migrate:local         # ローカルの D1 にテーブルと初期データを作る
npm run dev                      # http://localhost:8787
```

同じ Wi-Fi のスマホからは `http://<Mac の IP アドレス>:8787` で開ける(`npm run dev` は `--ip 0.0.0.0` で起動する)。

### テスト

```sh
npm run check   # 整形と lint・型チェック・RDRA の地図とコードの突き合わせ・フックとスクリプトのテスト・テストをまとめて走らせる(変更したら毎回これ)
npm run format  # 整形と、安全に直せる lint の指摘を直す
npm test        # API のテストだけ
npm run test:e2e  # 画面のテスト(10 秒ほど)。画面を変えたら走らせる
```

テストは `@cloudflare/vitest-plugin` で Workers の実行環境の中で動き、D1 もローカルの本物を使う(`.dev.vars` は要らない)。
日付の区切り、合言葉、チェックの付け外し、家事と家族の追加・名前の変更・削除・並べ替え(文字数や、おかしな値を断ること)、毎朝のリセットで記録が残ること、過去の日の付け外しと 7 日の範囲、集計の数え方、家族の色、「ありがとう」の決まり、ポイントの数え方と使い方、家事の担当、買い物メモ(同じ品名・上限・買った品が日付で見えなくなること・記録が残ること)、ありがとう通信(月の区切りと 4:00 の境目・見られる号の範囲・7 日のうちは数が変わること・数え方・記録の無い時期の見せ方)とボードのお知らせの月、ログに出すものと出さないものを確かめる。

#### 画面のテスト

`e2e/` は Playwright で、スマホの大きさのブラウザを実際に動かす。合言葉と名前選び、タップで完了と「元に戻す」、長押しの「だれが やった?」、買い物メモ、＋から足す今日だけのタスク、過去の日を見ながらの並べ替え、通信できないとき(画面が元に戻る・つながると最新になる・続けて操作したとき)、集計とごほうびのページ、ありがとう通信のページ(設定と集計からの入口・‹ ›・これまでの号・名前を選んでいない端末・合言葉の無い端末)とボードのお知らせ(読む・×・ほかの入口から開いたあと・次の月の号・過去の日には出ない)を確かめる。はじめての Mac では、先にブラウザを入れる。

```sh
npx playwright install --only-shell chromium
```

- 試し用の合言葉と、走らせるたびに作り直す専用の DB(`.wrangler/e2e`)を使う。ふだんの手元の DB と `.dev.vars`、本番には触らない
- `npm run check` には入れていない(`check` は作業を終えるたびに走るので、速いままにする)。CI ではどちらも走り、落ちたらマージできない
- 落ちたときは、そこまでの画面の記録が `test-results/` に残る。`npx playwright show-trace test-results/<テスト>/trace.zip` で見られる(CI では実行結果のページから落とせる)
- 動かすのは Chromium だけ。iPhone の Safari だけで起きる不具合は見つけられない

### リセットを試す

- 日付をまたがせる: `npx wrangler d1 execute kaji-board --local --command "UPDATE meta SET value='2000-01-01' WHERE key='board_date'"` のあと、画面を再読み込みする
- Cron を試す: `npx wrangler dev --test-scheduled` で起動し、`curl "http://localhost:8787/__scheduled?cron=0+19+*+*+*"`
  (日付が変わっていないときは何もしないので、先に上のコマンドで日付を戻しておく)

## デプロイ

Cloudflare のアカウント(無料プランで可)が必要。

```sh
npx wrangler login                     # ブラウザで Cloudflare にログイン
npx wrangler d1 create kaji-board      # 出てきた database_id を wrangler.jsonc の database_id に貼る
npx wrangler d1 migrations apply kaji-board --remote   # 本番の D1 にテーブルと初期データを作る(2 回目からは npm run db:migrate:remote)
npx wrangler secret put FAMILY_PASSPHRASE   # 家族の合言葉を入力
npm run deploy                         # https://kaji-board.<あなたのサブドメイン>.workers.dev
```

2 回目からの反映は、下の「本番に反映する」のコマンドで行う。

デプロイ後、家族のスマホでその URL を開き、合言葉を入れて「私は○○」を選ぶ。
ホーム画面への追加は、iPhone は Safari の共有ボタン →「ホーム画面に追加」、Android は Chrome のメニュー →「ホーム画面に追加」。

合言葉を変えるときは、もう一度 `npx wrangler secret put FAMILY_PASSPHRASE`。

## 本番に反映する

PR をマージして `git pull` した main で、1 つのコマンドを走らせる。

```sh
npm run release                 # 反映する
npm run release -- --status     # 本番で動いているコミットと、まだ反映していない変更を見る
```

次の順に進み、失敗したらそこで止まる。

1. main で、GitHub の main と同じで、反映されるファイルに変更が残っていないか確かめる
2. `npm run check`
3. 当てていない migration があれば、本番の DB を書き出してから当てる(コードより先。逆にすると、新しいコードが無いテーブルを読みにいく)
4. デプロイする。コミットの番号と件名が、Cloudflare のデプロイの履歴に残る
5. 本番の画面が新しくなり、合言葉なしの `/api/board` が 401 を返すまで待つ(直後は新旧が混ざるので、3 分ほどまでやり直す)

反映したあとにおかしいと分かったら、`npx wrangler rollback` でコードを前の版に戻せる(DB の migration は戻らない)。

## ログの見方

本番のエラーと、毎朝のリセットの結果を、Cloudflare の Workers Logs に残している(無料プランで 7 日前まで。1 日 0.5GB を超えるとその日は止まるが、課金はされない)。

Cloudflare のダッシュボード →「Workers & Pages」→ `kaji-board` →「Observability」を開き、`event` で絞り込む。今まさに起きていることを見るなら、`npx wrangler tail kaji-board`。

| `event` | いつ出るか | おもな中身 |
| --- | --- | --- |
| `reset` | リセットした | `by`(`cron` = 毎朝 4:00、`access` = その日最初のアクセス)、`from`・`to`(日付)、`archived`(記録に写した家事の数) |
| `reset_skipped` | Cron が動いたが、もうリセット済みだった | `date` |
| `reset_failed` | リセットに失敗した(何も変わらず、次のアクセスでやり直す) | `by`、`from`・`to`、`error` |
| `api_error` | API で予想しないエラーが起きた(画面には 500) | `method`、`path`、`error` |

- 毎朝 4:00 すぎに `reset` か `reset_skipped` が 1 件ある。どちらも無い日は、Cron が動いていない
- 合言葉・Cookie・家族の名前・家事や品の名前は、ログに出さない。アクセスごとの自動のログも、家族の IP アドレスなどが残りうるので切ってある(`wrangler.jsonc` の `invocation_logs`)
- 起きたことを知らせる仕組み(メールなど)は無い。気になったときに見にいく

## 依存の更新

Dependabot(`.github/dependabot.yml`)が、npm と GitHub Actions の更新を月 1 回、まとめた PR で出す。大きな版の更新だけは 1 つずつ別の PR になる。
脆弱性は `npm audit` で見る。直せる版が無い間はマージが止まってしまうので、`npm run check` には入れていない。

`package.json` の `overrides` は、`miniflare`(`wrangler` とテストが使う)が脆弱性のある `ws` を固定しているための差し替え。`npm view miniflare dependencies.ws` が 8.23.4 以上になったら消す。

## バックアップと戻し方

本番の DB(家族の名前と家事の記録)を、Mac の Google ドライブの「マイドライブ/バックアップ/kaji-board」に書き出す。書き出したファイルは自動では消さない。
**このリポジトリは公開なので、書き出したファイルを中に置かない。** Google ドライブのフォルダも共有しない。

```sh
npm run db:backup                  # 今すぐ書き出す
npm run db:backup -- --install     # この Mac で、毎週日曜 10:00 に自動で書き出す(--uninstall でやめる)
```

- `npm run db:migrate:remote` は、先に書き出してから migration を当てる。書き出せなければ当てない
- 書き出すたびに、戻せるファイルかを確かめる(メモリの中の SQLite に読み込み、テーブルと件数を見る)。だめなら残さずに失敗にする
- 自動の書き出しが失敗したら、Mac に通知が出る。記録は `~/Library/Logs/kaji-board-backup.log`
- 置き場所を変えるときは、環境変数 `KAJI_BACKUP_DIR` に入れる(`--install` のときに入れておくと、自動のほうにも効く)

### 戻す: 7 日以内なら Time Travel

Cloudflare が自動で取っている記録から、時刻を指定して戻す(無料プランでは 7 日前まで)。**今の本番を上書きし、その時刻よりあとの操作は消える。** 先に `npm run db:backup` をしておく。

```sh
npx wrangler d1 time-travel info kaji-board --timestamp "2026-12-12T09:00:00+09:00"      # 戻る先を確かめる
npx wrangler d1 time-travel restore kaji-board --timestamp "2026-12-12T09:00:00+09:00"
```

終わりに出る「previous bookmark」を控えておくと、戻す前の状態にも戻れる。

### 戻す: 書き出したファイルから

まず手元で中身を確かめる。`--persist-to` を付けて、ふだんのローカルの DB とは別の場所に読み込む。

```sh
npx wrangler d1 execute kaji-board --local --persist-to /tmp/kaji-restore --file "<書き出したファイル>"
npx wrangler d1 execute kaji-board --local --persist-to /tmp/kaji-restore --command "SELECT COUNT(*), MAX(date) FROM history"
```

本番に戻すときは、今の DB には読み込まず(同じ名前のテーブルがあるので失敗する)、新しい DB を作って切り替える。

```sh
npx wrangler d1 create kaji-board-restored
npx wrangler d1 execute kaji-board-restored --remote --file "<書き出したファイル>"
```

出てきた `database_id` と `database_name` を `wrangler.jsonc` に入れて、PR でマージしてから `npm run release` する。前の DB は、落ち着くまで消さない。
本番を書き換える操作なので、本人がターミナルで行う(Claude Code からは、フックが `--remote --file` を止める)。

## 無料枠の目安

20 秒ごとのポーリングは、アプリを開いている間だけ動く。家族 4 人が 1 日 30 分ずつ開いても 1 日 400 リクエスト程度で、Workers(1 日 10 万リクエスト)・D1(1 日 500 万行の読み取り)の無料枠に対して十分小さい。

## まだやっていないこと

- リアルタイム反映(Durable Objects / WebSocket)
- オフライン時の操作の保存(Service Worker)
- 合言葉の総当たり対策は、失敗時に少し待たせるだけ
- 並べ替えは ↑↓ ボタン(ドラッグではない)

## ファイル

```
.github/workflows/       CI(PR と main で npm run check と画面のテスト)
.claude/                 Claude Code のフック(決まりを機械的に守らせる)・役割ごとのサブエージェント・スキル
CLAUDE.md                作業するときに守ること(流れ・本番反映・変えてはいけないもの)
src/index.ts             API と Cron(Hono)
public/                  画面(index.html, app.js, stats.html, stats.js, letter.html, letter.js, rewards.html, rewards.js, style.css, manifest, アイコン)
migrations/              D1 のスキーマと初期データ
test/                    API のテスト(vitest。npm run check)
e2e/                     画面のテスト(Playwright。npm run test:e2e)
vitest.config.ts         API のテストの設定
playwright.config.ts     画面のテストの設定(試し用のサーバーと DB)
scripts/make-icons.mjs   PNG アイコンを作る(依存なし。npm run icons)
scripts/check-rdra.mjs   RDRA の地図とコードのずれを見る(依存なし。npm run check の中で走る)
scripts/backup-db.mjs    本番の DB を書き出す(依存なし。npm run db:backup)
scripts/release.mjs      本番に反映する(依存なし。npm run release)
scripts/test-*.mjs       フック・バックアップ・反映のテスト(依存なし。npm run check の中で走る)
docs/rdra/               RDRA の地図(要件の整理)と、要件定義の差分
docs/specs/              機能ごとの仕様と設計
wrangler.jsonc           Workers の設定(D1・Cron・静的アセット)
```
