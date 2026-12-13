import { defineConfig, devices } from '@playwright/test'

// 画面のテスト(e2e/)。試し用の合言葉と、走らせるたびに作り直す専用の DB で wrangler dev を起動する。
// ふだんの手元の DB(.wrangler/state)と .dev.vars、本番には触らない
const PORT = 8790
const DB_DIR = '.wrangler/e2e'
const LOCAL_DB = `--local --persist-to ${DB_DIR}`

export default defineConfig({
  testDir: './e2e',
  // 1 つの DB を分け合うので、1 つずつ順に走らせる
  workers: 1,
  reporter: 'list',
  // 通信や描画の待ちを長引かせず、落ちたら早く分かるようにする
  timeout: 20_000,
  use: {
    ...devices['Pixel 7'], // スマホの大きさで、指でさわる画面
    baseURL: `http://localhost:${PORT}`,
    locale: 'ja-JP',
    timezoneId: 'Asia/Tokyo',
    // 落ちたときだけ、そこまでの画面の記録を test-results/ に残す
    trace: 'retain-on-failure',
  },
  webServer: {
    command: [
      `rm -rf ${DB_DIR}`,
      `wrangler d1 migrations apply kaji-board ${LOCAL_DB}`,
      `wrangler d1 execute kaji-board ${LOCAL_DB} --file e2e/seed.sql`,
      `wrangler dev --port ${PORT} --inspector-port 0 --persist-to ${DB_DIR} --var FAMILY_PASSPHRASE:e2e-passphrase`,
    ].join(' && '),
    url: `http://localhost:${PORT}`,
    // ほかで起動したサーバー(別の DB かもしれない)は使わない
    reuseExistingServer: false,
    timeout: 60_000,
  },
})
