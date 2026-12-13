// 本番への反映を、決まった順番で行う。どこかで失敗したら、その先へは進まない。依存なし
//   1. main で、GitHub と同じで、反映されるファイルに変更が残っていないか確かめる
//   2. npm run check
//   3. 当てていない migration があれば、バックアップを取ってから当てる(コードより先。逆だと無いテーブルを読みにいく)
//   4. デプロイ(コミットの番号を付ける)
//   5. 本番が動いていて、新しい画面になっているか確かめる
// 使い方:
//   npm run release                 反映する
//   npm run release -- --status     本番で動いているコミットと、まだ反映していない変更を見る
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { RELEASE_FILES } from '../.claude/hooks/lib.mjs'

const root = join(import.meta.dirname, '..')
const wrangler = join(root, 'node_modules', '.bin', 'wrangler')
// 本番と中身を見くらべる画面のファイル(/ は index.html)
const PAGES = { '/': 'index.html', '/app.js': 'app.js', '/stats.js': 'stats.js', '/rewards.js': 'rewards.js' }

const gitIn =
  (cwd) =>
  (...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd()

// 反映してよい状態かを見る。だめなら理由を投げる
export function assertReleasable(cwd = root) {
  const git = gitIn(cwd)
  const branch = git('branch', '--show-current')
  if (branch !== 'main') throw new Error(`main で行ってください。今のブランチ: ${branch || '(なし)'}`)
  const dirty = git('status', '--porcelain', '--', ...RELEASE_FILES)
  if (dirty) throw new Error(`コミットしていない変更が本番に出てしまいます。先に PR でマージしてください。\n${dirty}`)
  git('fetch', '--quiet', 'origin', 'main')
  if (git('rev-parse', 'HEAD') !== git('rev-parse', 'origin/main')) {
    throw new Error('手元の main が GitHub の main と違います。git pull で合わせてください')
  }
}

// 本番を見て、おかしいところを返す(無ければ空)。合言葉は使わない
export async function siteProblems(url, pages, get = fetch) {
  const problems = []
  for (const [path, expected] of Object.entries(pages)) {
    const res = await get(url + path)
    if (res.status !== 200) problems.push(`${path} が ${res.status}`)
    else if ((await res.text()) !== expected) problems.push(`${path} が古いまま`)
  }
  const api = await get(`${url}/api/board`)
  if (api.status !== 401) problems.push(`合言葉なしの /api/board が ${api.status}(401 のはず)`)
  return problems
}

// デプロイの直後は新旧のファイルが混ざるので、続けて 2 回よくなるまで、間をあけてやり直す
export async function waitForSite(url, pages, { get = fetch, tries = 18, wait = 10_000 } = {}) {
  let good = 0
  let problems = []
  for (let i = 0; i < tries; i++) {
    if (i > 0) await sleep(wait)
    problems = await siteProblems(url, pages, get).catch((e) => [`つながらない: ${e.message}`])
    good = problems.length === 0 ? good + 1 : 0
    if (good === 2) return
  }
  throw new Error(problems.join('、') || '確かめるたびに結果が変わります')
}

// コマンドを走らせて、画面に出しながら標準出力を返す。失敗したら投げる
function run(command, args) {
  const res = spawnSync(command, args, { cwd: root, encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'] })
  process.stdout.write(res.stdout ?? '')
  if (res.error || res.status !== 0) {
    throw new Error(`${args.join(' ')} が失敗しました(${res.error?.message ?? `終了コード ${res.status}`})`)
  }
  return res.stdout
}

const step = (text) => console.log(`\n== ${text}`)

/** 反映の本体。テストでは、本番に触る部分(exec・checkSite)を差し替える */
export async function release({ cwd = root, exec = run, checkSite = waitForSite } = {}) {
  step('反映してよい状態か確かめる')
  assertReleasable(cwd)
  const git = gitIn(cwd)
  const commit = git('rev-parse', '--short', 'HEAD')
  const subject = git('log', '-1', '--format=%s')

  step('npm run check')
  exec('npm', ['run', 'check'])

  step('当てていない migration を見る')
  // 「無い」とはっきり分かるときだけ飛ばす。文言が変わって分からなければ当てにいく(無ければ何も起きない)
  const list = exec(wrangler, ['d1', 'migrations', 'list', 'kaji-board', '--remote'])
  if (!list.includes('No migrations to apply')) exec('npm', ['run', 'db:migrate:remote'])

  // check や migration のあいだに変わっていないか、出す直前にもう一度見る
  assertReleasable(cwd)
  if (git('rev-parse', '--short', 'HEAD') !== commit)
    throw new Error('途中で main が進みました。もう一度走らせてください')

  step(`デプロイ ${commit}`)
  const message = [...subject].slice(0, 100).join('')
  const out = exec(wrangler, ['deploy', '--tag', commit, '--message', message])

  step('本番を確かめる(1 分ほどかかることがあります)')
  const url = out.match(/https:\/\/\S+\.workers\.dev/)?.[0]
  const pages = Object.fromEntries(
    Object.entries(PAGES).map(([path, file]) => [path, readFileSync(join(root, 'public', file), 'utf8')]),
  )
  try {
    if (!url) throw new Error('デプロイの出力から URL が分かりませんでした')
    await checkSite(url, pages)
  } catch (e) {
    throw new Error(
      `デプロイは済みましたが、本番の確認が通りません: ${e.message}\n前の版に戻すなら npx wrangler rollback(DB の migration は戻りません)`,
    )
  }
  console.log(`\n反映しました: ${commit} ${subject}\n${url}`)
}

// 本番で動いているコミットと、まだ反映していない変更
function status() {
  const json = (...args) => JSON.parse(execFileSync(wrangler, [...args, '--json'], { cwd: root, encoding: 'utf8' }))
  const git = gitIn(root)
  const { versions, created_on } = json('deployments', 'status')
  const { annotations } = json('versions', 'view', versions[0].version_id)
  const commit = annotations?.['workers/tag']
  const when = new Date(created_on).toLocaleString('sv-SE')
  if (!commit) return console.log(`${when} に反映。コミットの番号が付いていません(npm run release を使う前の反映)`)
  console.log(`本番: ${commit} ${annotations['workers/message'] ?? ''}(${when} に反映)`)
  git('fetch', '--quiet', 'origin', 'main')
  const waiting = git('log', '--oneline', `${commit}..origin/main`, '--', ...RELEASE_FILES)
  console.log(waiting ? `まだ反映していない変更:\n${waiting}` : '反映していない変更はありません')
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  try {
    if (process.argv.includes('--status')) status()
    else await release()
  } catch (e) {
    console.error(`\n止めました: ${e.message}`)
    process.exitCode = 1
  }
}
