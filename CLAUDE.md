# kaji-board

家族で共有する「今日の家事」チェックボード。Cloudflare Workers + Hono + D1 + Cron、画面は素の HTML・CSS・JS(ビルドなし)。
しくみ・セットアップ・できることは README.md にある。ここには作業するときに守ることだけを書く。

**本人への返事・報告・質問は、いつも日本語で書く**(本人は英語を読めない)。サブエージェントの報告を受けた直後も同じ。

## 作業の流れ

- main に直接コミット・プッシュしない。Issue → ブランチ → PR → マージ の順に進める
  - GitHub のルールセット「main を守る」で、main への直接プッシュ・強制プッシュ・削除は断られる。PR と CI の `check` が通ることが必須で、マージは squash だけ
  - ブランチ名: `<種類>/<Issue 番号>-<短い説明>`(例: `feat/1-past-days`、`test/3-automated-tests`)
  - PR 本文に `Closes #<Issue 番号>` を書く。マージは squash で、ブランチは消す
  - PR では GitHub Actions の `check`(`npm run check` と、画面のテスト `npm run test:e2e`)が走る。通ってからマージする
  - 設計が合意できていれば、マージまで Claude が行ってよい
- 機能づくりは、役割ごとのサブエージェント(`.claude/agents/`)に順に書かせる。本体は呼び出しと承認のとりつぎ、コミット・PR を受け持つ
  1. `spec-writer` が `docs/specs/<Issue 番号>-<名前>.md` に仕様を書く → 本人の承認
  2. `designer` が同じ文書に設計を書く → 本人の承認
  3. `implementer` が設計どおりに実装する
  4. `tester` が `test/` にテストを足し `npm run check` を通す。実装の食い違いは 3 に戻す
  5. `reviewer` が差分を読んで指摘する。直すものは 3・4 に戻す
  - 文言の直しなど小さな変更は、本体がそのまま行ってよい
- だれに届くか・何とぶつかるかがはっきりしない要求は、仕様の前に RDRA で考える(スキル `rdra`)。外側の層は本人に聞いて書くので、サブエージェントに任せない
- RDRA の地図(`docs/rdra/1〜4`)は、今のシステムと合わせておく。API・テーブル・画面・決まりを変えたら、同じ PR で地図も直す。要件定義の差分の文書がある機能は、マージする PR で地図に畳む
- 変更したら、コミットの前に `npm run check`(整形と lint・型チェック・RDRA の地図とコードの突き合わせ・フックとスクリプトのテスト・テスト)を通す
- 画面(`public/`)を変えたら、`npm run test:e2e`(スマホの大きさのブラウザで動かすテスト)も通す。`check` には入っていないが、CI では必ず走る。画面の主な流れを足したり変えたりしたら、`e2e/` のテストも直す
- 動きを変えたら、`test/` にテストを足す。テストは Workers の実行環境と本物の D1 の上で動く

## フック(`.claude/settings.json`)

Claude Code のフックで、上の決まりの一部を機械的に止める。止められたら、理由を読んで決まりどおりにやり直す(フックを外して通さない)。

- ファイルを書きかえたとき: Biome で整形する。直せない lint の指摘は Claude に返るので、そのまま直す
- 作業を終えるとき: main に入っていないコードか RDRA の地図(`docs/rdra/`)の変更があれば `npm run check` を走らせ、落ちていたら終われない
- main ブランチでの `git commit` は止まる
- `.dev.vars` に触る編集・コマンドと、main に入っている `migrations/*.sql` の書き換え(編集と、`sed -i`・`>`・`mv`・`rm` などのコマンド)は止まる(コミットメッセージなど文章の中に書くのはよい)
- 本番の D1 への `wrangler d1 execute --remote` は、`--command` で読むだけの SQL のときだけ通る
- 本番への反映(`npm run release`・`npm run deploy`・`npm run db:migrate:remote` と、その中身の `wrangler`)は、main にいて、反映されるファイルにコミットしていない変更が無いときだけ通る。ブランチの切り替えとは別のコマンドに分ける
- フックはうっかりを防ぐもので、シェルの書き方をすべては見分けられない(変数や、スクリプトの中身は見ない)。止まらなくても、決まりは守る
- フックを変えたら、`scripts/test-hooks.mjs` に「止まる・通る」のテストを足す

## 本番に反映する

- マージしたあと、main で行う
- `npm run release` で反映する。`npm run check` → migration(あれば。先に本番の DB を Google ドライブに書き出す)→ デプロイ → 本番の確認、の順に進み、失敗したら止まる。止まったら、`npm run deploy` などを直に走らせて飛ばさず、原因を直す
- 本番で動いているコミットと、まだ反映していない変更は `npm run release -- --status` で見る
- テストや文書だけの変更は、反映しなくてよい

## 変えてはいけないもの

- 当て済みの `migrations/*.sql` は書き換えない。変更は新しい番号のファイルを足す
- `history` テーブルは分析用に消さずにためる。行を消す処理を足さない(画面で見せるのは 7 日前までと分けて考える)
- 買い物メモ(`shopping_items`)の買った行も、分析用に消さずにためる。消してよいのは、まだ買っていない品を × で消すときだけ
- 本番のログに、合言葉・Cookie・家族の名前・家事や品の名前を出さない。ログは `src/index.ts` の `log()`・`logError()` で出し、種類(`event`)を足したら README の「ログの見方」と `test/logs.test.ts` にも足す
- 本番の DB の書き出し(家族の記録)を、この公開リポジトリ・Issue・PR に入れない。戻し方は README の「バックアップと戻し方」
- `.dev.vars` は読まない・書かない。合言葉は `wrangler secret put FAMILY_PASSPHRASE` で本人が入れる
- `wrangler.jsonc` の `database_id` は本番の D1。勝手に変えない

## 書き方の決まり

- 整形と lint は Biome(`biome.jsonc`)。崩れたら `npm run format` で直す。ルールを外すときは、`biome.jsonc` か `biome-ignore` のコメントに理由を書く
- 画面の JS(`public/*.js`)も型チェックにかける(`// @ts-check` と `public/tsconfig.json`)。型は JSDoc で書く。input の value や dialog の showModal を使う要素は `$as('#id', HTMLInputElement)` のように種類をはっきりさせて取る
- 依存はなるべく増やさない。画面(`public/`)には外部ライブラリを入れない
- コードコメントは日本語。まわりのコードの書き方と量に合わせる
- 見た目は Cobalt Paper に合わせる。色や大きさは `public/style.css` の `:root` のトークンを使う
- 家事の「日付」は JST 4:00 区切り。サーバーでは `boardDate()` で求め、画面はサーバーから受け取った日付をもとにする
