// .claude/hooks/ のフックが、止めるものを止め、ふつうの作業を止めないことを確かめる。依存なし
// 一時フォルダに小さな git リポジトリを作り、フックに JSON を渡して返事を見る(渡したコマンドは実行しない)
// 使い方: npm run test:scripts(npm run check の中でも走る)
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, describe, it } from 'node:test'

const hooks = join(import.meta.dirname, '..', '.claude', 'hooks')
const repo = realpathSync(mkdtempSync(join(tmpdir(), 'kaji-hooks-')))
const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' })
const write = (file, text) => writeFileSync(join(repo, file), text)

before(() => {
  for (const dir of ['migrations', 'src']) mkdirSync(join(repo, dir))
  write('migrations/0001_init.sql', 'SELECT 1;\n')
  write('migrations/0002_history.sql', 'SELECT 1;\n')
  write('src/index.ts', '\n')
  write('package.json', '{"scripts":{"check":"test ! -e memo-fail"}}\n') // memo-fail を置くと check が落ちる
  git('init', '-q', '-b', 'main')
  git('add', '.')
  git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '--no-gpg-sign', '-m', 'init')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
})
// テストの中で変えたファイルとブランチを元に戻す
afterEach(() => {
  git('switch', '-q', '--discard-changes', 'main')
  git('clean', '-fdq')
})
after(() => rmSync(repo, { recursive: true, force: true }))

function run(hook, input) {
  const res = spawnSync('node', [join(hooks, hook)], {
    cwd: repo,
    env: { ...process.env, CLAUDE_PROJECT_DIR: repo },
    input: JSON.stringify(input),
    encoding: 'utf8',
  })
  assert.equal(res.status, 0, res.stderr)
  return res.stdout ? JSON.parse(res.stdout) : null
}
// 止めたときは理由、通したときは null
const bash = (command, cwd = repo) =>
  run('guard-bash.mjs', { cwd, tool_input: { command } })?.hookSpecificOutput.permissionDecisionReason ?? null
const edit = (file) =>
  run('guard-edit.mjs', { tool_input: { file_path: join(repo, file) } })?.hookSpecificOutput.permissionDecisionReason ??
  null

const stops = (command, reason) => it(`止まる: ${command}`, () => assert.match(bash(command) ?? '(通った)', reason))
const passes = (command) => it(`通る: ${command}`, () => assert.equal(bash(command), null))

describe('当て済みの migration を Bash で書き換えない', () => {
  const reason = /当て済みの migration/
  stops('sed -i s/a/b/ migrations/0001_init.sql', reason)
  stops(`sed -i '' -e 's/a b/c/' "migrations/0001_init.sql"`, reason)
  stops('perl -pi -e s/a/b/ ./migrations/0001_init.sql', reason)
  stops('echo x >> migrations/0001_init.sql', reason)
  stops("cat > migrations/0001_init.sql <<'SQL'\nSELECT 1;\nSQL", reason)
  stops("cat <<'SQL' > migrations/0001_init.sql\nSELECT 1;\nSQL", reason)
  stops('echo x | tee -a migrations/0001_init.sql', reason)
  stops('mv migrations/0001_init.sql migrations/0009_init.sql', reason)
  stops('cp /tmp/x.sql migrations/0001_init.sql', reason)
  stops('cp /tmp/0001_init.sql migrations/', reason)
  stops('rm -rf migrations', reason)
  stops('rm migrations/*.sql', reason)
  stops('git rm migrations/0001_init.sql', reason)
  stops('cd migrations && rm 0001_init.sql', reason)
  stops("# it's a comment\nrm migrations/0001_init.sql", reason)
  stops(`bash -c 'rm migrations/0001_init.sql'`, reason)
  it('止まる: 絶対パスと、migrations の中からの相対パス', () => {
    assert.match(bash(`rm ${repo}/migrations/0001_init.sql`) ?? '', reason)
    assert.match(bash('rm 0001_init.sql', join(repo, 'migrations')) ?? '', reason)
  })

  passes('cat migrations/0001_init.sql')
  passes('sed -n 1,5p migrations/0001_init.sql')
  passes(`sed -i '' s/a/b/ src/index.ts`)
  passes('grep -i table migrations/*.sql > /tmp/out.txt 2>&1')
  passes('cp migrations/0001_init.sql /tmp/x.sql')
  passes("cat > migrations/0003_new.sql <<'SQL'\nSELECT 1;\nSQL")
  passes('rm migrations/0003_new.sql')
  passes('cp /tmp/0003_new.sql migrations/')
  passes('mv /tmp/x.txt .')
  passes('gh pr create --body "rm migrations/0001_init.sql は止まる"')
})

describe('本番の D1 は読むだけ', () => {
  const reason = /本番の D1/
  const execute = (sql) => `npx wrangler d1 execute kaji-board --remote --command "${sql}"`
  stops(execute('DELETE FROM history'), reason)
  stops(execute("UPDATE meta SET value = '2000-01-01'"), reason)
  stops(execute('SELECT 1; DROP TABLE history'), reason)
  stops(execute('WITH x AS (SELECT 1) DELETE FROM history'), reason)
  stops(execute("SELECT 1 -- '\n; DELETE FROM history -- '"), reason)
  stops('wrangler d1 execute kaji-board --command="DELETE FROM history" --remote', reason)
  stops('npx wrangler d1 execute kaji-board --remote --file fix.sql', reason)
  stops('cd src && ./node_modules/.bin/wrangler d1 execute kaji-board --remote --command "DELETE FROM history"', reason)

  passes(execute('SELECT COUNT(*) FROM history'))
  passes(execute("SELECT created_at FROM tasks WHERE title = 'delete; drop'"))
  passes(execute('WITH x AS (SELECT 1) SELECT * FROM x;'))
  passes(execute('PRAGMA table_info(history)'))
  passes('npx wrangler d1 execute kaji-board --local --command "DELETE FROM history"')
  passes('npx wrangler d1 migrations list kaji-board --remote')
})

describe('本番への反映は、変更の残っていない main で行う', () => {
  const commands = [
    'npm run release',
    'node scripts/release.mjs',
    'npm run deploy',
    'npm run db:migrate:remote',
    'npx wrangler deploy',
    'npx wrangler --config wrangler.jsonc deploy',
    'npx wrangler versions deploy',
    'CI=1 npx wrangler d1 migrations apply kaji-board --remote',
    'npm run check && npm run deploy',
  ]
  for (const command of commands) {
    it(`main なら通り、ほかのブランチでは止まる: ${command}`, () => {
      assert.equal(bash(command), null)
      git('switch', '-q', '-c', 'feat/1-x')
      assert.match(bash(command) ?? '(通った)', /main で行う/)
      git('switch', '-q', 'main')
      git('branch', '-D', 'feat/1-x')
    })
  }
  it('反映されるファイルに、コミットしていない変更があれば止まる', () => {
    write('src/index.ts', 'changed\n')
    assert.match(bash('npm run deploy') ?? '(通った)', /src\/index\.ts/)
  })
  it('反映に関係ないファイルの変更なら通る', () => {
    write('memo.md', 'memo\n')
    assert.equal(bash('npm run deploy'), null)
  })
  stops('git switch feat/1-x && npm run deploy', /別のコマンド/)

  it('反映しないコマンドは、ほかのブランチでも通る', () => {
    git('switch', '-q', '-c', 'feat/2-x')
    for (const command of [
      'npx wrangler deploy --dry-run',
      'npx wrangler deployments list',
      'npm run release -- --status',
      'npm run db:migrate:local',
      'npm run dev',
      'gh issue create --title "npm run deploy を直す"',
      "cat > /tmp/x.md <<'EOF'\nnpm run deploy\nEOF",
    ])
      assert.equal(bash(command), null, command)
    git('switch', '-q', 'main')
    git('branch', '-D', 'feat/2-x')
  })
})

describe('今までの決まり', () => {
  stops('git commit -m x', /main に直接コミットしない/)
  passes('git switch -c feat/1-x && git commit -m x')
  stops('cat .dev.vars', /シークレット/)
  passes('cp .dev.vars.example /tmp/x')
  passes('gh issue create --body ".dev.vars は 読まない"')

  it('Edit / Write: 当て済みの migration とシークレットは止まり、ほかは通る', () => {
    assert.match(edit('migrations/0001_init.sql') ?? '(通った)', /当て済みの migration/)
    assert.match(edit('.dev.vars') ?? '(通った)', /シークレット/)
    assert.equal(edit('migrations/0003_new.sql'), null)
    assert.equal(edit('.dev.vars.example'), null)
    assert.equal(edit('src/index.ts'), null)
  })

  it('作業を終えるとき: コードの変更があり npm run check が落ちていたら止まる', () => {
    assert.equal(run('stop-check.mjs', {}), null) // 変更なし
    write('src/index.ts', 'changed\n')
    assert.equal(run('stop-check.mjs', {}), null) // 変更あり、check は通る
    write('memo-fail', '')
    assert.equal(run('stop-check.mjs', {})?.decision, 'block')
    assert.equal(run('stop-check.mjs', { stop_hook_active: true }), null) // 止め続けない
  })

  it('作業を終えるとき: 画面のテストだけの変更でも check を走らせ、コードでないファイルだけなら走らせない', () => {
    write('memo-fail', '')
    assert.equal(run('stop-check.mjs', {}), null)
    mkdirSync(join(repo, 'e2e'))
    write('e2e/board.spec.ts', '\n')
    assert.equal(run('stop-check.mjs', {})?.decision, 'block')
  })
})
