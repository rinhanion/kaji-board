// 反映(scripts/release.mjs)が、正しい順番で進み、途中で失敗したら先へ進まないことを確かめる。本番には触らない
// 使い方: npm run test:scripts(npm run check の中でも走る)
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, describe, it } from 'node:test'
import { assertReleasable, release, waitForSite } from './release.mjs'

// GitHub のかわりのリポジトリ(origin)と、手元のリポジトリ(repo)
const dir = mkdtempSync(join(tmpdir(), 'kaji-release-'))
const repo = join(dir, 'repo')
const git = (...args) =>
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
    cwd: repo,
    stdio: 'ignore',
  })
const commit = () => git('commit', '-q', '--no-gpg-sign', '--allow-empty', '-m', 'fix: てすと')

before(() => {
  mkdirSync(join(repo, 'src'), { recursive: true })
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(dir, 'origin.git')])
  git('init', '-q', '-b', 'main')
  git('remote', 'add', 'origin', join(dir, 'origin.git'))
  writeFileSync(join(repo, 'src', 'index.ts'), '\n')
  git('add', '.')
  commit()
  git('push', '-q', 'origin', 'main')
})
beforeEach(() => {
  git('switch', '-q', '--discard-changes', 'main')
  git('reset', '-q', '--hard', 'origin/main')
  git('clean', '-fdq')
})
after(() => rmSync(dir, { recursive: true, force: true }))

describe('反映してよい状態か', () => {
  it('GitHub と同じ main なら通る。反映に関係ないファイルの変更はよい', () => {
    writeFileSync(join(repo, 'memo.md'), 'memo\n')
    assertReleasable(repo)
  })
  it('ほかのブランチ・残っている変更・GitHub とのずれがあれば止まる', () => {
    git('switch', '-q', '-C', 'feat/1-x')
    assert.throws(() => assertReleasable(repo), /main で行って/)
    git('switch', '-q', 'main')
    writeFileSync(join(repo, 'src', 'index.ts'), 'changed\n')
    assert.throws(() => assertReleasable(repo), /src\/index\.ts/)
    git('checkout', '-q', '--', 'src')
    commit()
    assert.throws(() => assertReleasable(repo), /GitHub の main と違います/)
  })
})

describe('反映の順番', () => {
  // 走らせたコマンドを順に控える。fail に当たるものは失敗させる
  async function trial({ pending = false, fail, site = async () => {}, during } = {}) {
    const ran = []
    const exec = (command, args) => {
      const line = [command.split('/').at(-1), ...args].join(' ')
      ran.push(line)
      during?.(line)
      if (fail && line.startsWith(fail)) throw new Error(`${fail} が失敗`)
      if (line.includes('migrations list')) return pending ? '0008_x.sql' : '✅ No migrations to apply!'
      return line.startsWith('wrangler deploy') ? 'Deployed\n  https://kaji.example.workers.dev\n' : ''
    }
    const error = await release({
      cwd: repo,
      exec,
      checkSite: async (url) => {
        ran.push(`見る ${url}`)
        await site()
      },
    }).then(
      () => null,
      (e) => e.message,
    )
    return { ran: ran.map((l) => l.replace(/--tag [0-9a-f]{7,}/, '--tag <番号>')), error }
  }
  const CHECK = 'npm run check'
  const LIST = 'wrangler d1 migrations list kaji-board --remote'
  const MIGRATE = 'npm run db:migrate:remote'
  const DEPLOY = 'wrangler deploy --tag <番号> --message fix: てすと'
  const SEE = '見る https://kaji.example.workers.dev'

  it('migration が無ければ、check → デプロイ → 本番の確認', async () => {
    assert.deepEqual(await trial(), { ran: [CHECK, LIST, DEPLOY, SEE], error: null })
  })
  it('migration があれば、デプロイより先に当てる', async () => {
    assert.deepEqual(await trial({ pending: true }), { ran: [CHECK, LIST, MIGRATE, DEPLOY, SEE], error: null })
  })
  it('途中で失敗したら、先へ進まない', async () => {
    assert.deepEqual((await trial({ fail: CHECK })).ran, [CHECK])
    assert.deepEqual((await trial({ fail: LIST })).ran, [CHECK, LIST])
    assert.deepEqual((await trial({ pending: true, fail: MIGRATE })).ran, [CHECK, LIST, MIGRATE])
    assert.deepEqual((await trial({ fail: 'wrangler deploy' })).ran, [CHECK, LIST, DEPLOY])
  })
  it('main でなければ、何も走らせない', async () => {
    git('switch', '-q', '-C', 'feat/1-x')
    const { ran, error } = await trial()
    assert.deepEqual(ran, [])
    assert.match(error, /main で行って/)
  })
  it('check のあいだにファイルが変わったら、デプロイしない', async () => {
    const during = (line) => line === CHECK && writeFileSync(join(repo, 'src', 'index.ts'), 'changed\n')
    const { ran, error } = await trial({ during })
    assert.deepEqual(ran, [CHECK, LIST])
    assert.match(error, /src\/index\.ts/)
  })
  it('本番の確認が通らなければ失敗にして、戻し方を出す', async () => {
    const { error } = await trial({
      site: async () => {
        throw new Error('/ が 500')
      },
    })
    assert.match(error, /\/ が 500[\s\S]*wrangler rollback/)
  })
})

describe('本番の確認', () => {
  const pages = { '/': 'new', '/app.js': 'new' }
  // 見にいくたびに、versions の次の状態になる本番
  const site = (versions) => {
    let visit = -1
    return async (url) => {
      const { pathname } = new URL(url)
      if (pathname === '/') visit++
      const now = { page: 'new', status: 200, api: 401, ...versions[Math.min(visit, versions.length - 1)] }
      return pathname === '/api/board' ? new Response('', { status: now.api }) : new Response(now.page, now)
    }
  }
  const see = (versions) => waitForSite('https://kaji.example', pages, { get: site(versions), tries: 5, wait: 0 })

  it('はじめ古くても、続けて 2 回よければ通る', async () => {
    await see([{ page: 'old' }, {}, { page: 'old' }, {}, {}])
  })
  it('古いまま・落ちている・合言葉なしで見えてしまうなら失敗', async () => {
    await assert.rejects(see([{ page: 'old' }]), /古いまま/)
    await assert.rejects(see([{ status: 500 }]), /\/ が 500/)
    await assert.rejects(see([{ api: 200 }]), /401 のはず/)
  })
})
