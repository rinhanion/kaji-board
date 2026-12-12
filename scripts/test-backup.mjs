// バックアップ(scripts/backup-db.mjs)が、戻せない書き出しを見のがさないことを確かめる。本番には触らない
// 使い方: npm run test:scripts(npm run check の中でも走る)
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { it } from 'node:test'
import { verifyDump } from './backup-db.mjs'

const root = join(import.meta.dirname, '..')
const schema = readdirSync(join(root, 'migrations'))
  .filter((f) => f.endsWith('.sql'))
  .sort()
  .map((f) => readFileSync(join(root, 'migrations', f), 'utf8'))
  .join('\n')
const clear = 'DELETE FROM members;'
const papa = "INSERT INTO members (id, name) VALUES (100, 'パパ');"
const history = `INSERT INTO history (id, date, task_id, title, kind, sort, created_at, done_at)
  VALUES (1, '2026-12-01', 1, 'ゴミ出し', 'daily', 1, 0, 1);`
const doer = "INSERT INTO history_doers (history_id, member_id, name) VALUES (1, 100, 'パパ');"

it('今のテーブルの形の書き出しを読み込み、件数を返す', () => {
  const counts = verifyDump([schema, clear, papa, history, doer].join('\n'))
  assert.deepEqual(counts, { members: 1, history: 1, history_doers: 1 })
})
it('とちゅうで切れた書き出しは失敗にする', () => {
  assert.throws(() => verifyDump(`${schema}\nINSERT INTO members (id, na`))
  assert.throws(() => verifyDump(''))
})
it('家族がいない・つながりの切れた書き出しは失敗にする', () => {
  assert.throws(() => verifyDump(`${schema}\n${clear}`), /家族が 1 人も/)
  assert.throws(
    () => verifyDump(`${schema}\n${papa}\nPRAGMA foreign_keys = OFF;\nINSERT INTO task_doers VALUES (999, 100);`),
    /つながりの切れた行/,
  )
})
it('リポジトリの中には書き出さない(本番に触る前に止まる)', () => {
  const res = spawnSync('node', [join(root, 'scripts', 'backup-db.mjs')], {
    env: { ...process.env, KAJI_BACKUP_DIR: join(root, 'backups') },
    encoding: 'utf8',
  })
  assert.equal(res.status, 1)
  assert.match(res.stderr, /公開リポジトリの中には/)
})
