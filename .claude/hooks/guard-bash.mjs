// PreToolUse(Bash): 次のコマンドを止める
// - main ブランチでのコミットと、.dev.vars に触るもの
// - 当て済みの migration を書き換えるもの
// - 本番の D1 に、読むだけではない SQL を流すもの
// - main 以外のブランチや、コミットしていない変更があるときの、本番への反映
import { statSync } from 'node:fs'
import path from 'node:path'
import {
  appliedMigrations,
  deny,
  git,
  migrationReason,
  projectDir,
  RELEASE_FILES,
  readInput,
  relPath,
  SECRET_REASON,
} from './lib.mjs'
import { parseCommands, programOf } from './shell.mjs'

const input = await readInput()
const command = String(input.tool_input?.command ?? '')

// 文章として書かれた部分(ヒアドキュメントの中身と、空白を含む引用符の中)は除く。
// コミットメッセージや PR 本文で「.dev.vars」と書いただけで止めないため
const code = command
  .replace(/<<-?\s*(['"]?)(\w+)\1[\s\S]*?\n\2(?=\n|$)/g, ' ')
  .replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (q) => (/\s/.test(q) ? ' ' : q)) // 引用符は左から順に組にする

// .dev.vars に触るコマンド(見本の .dev.vars.example は除く)
if (/\.dev\.vars(?!\.example)/.test(code)) deny(SECRET_REASON)

// main でのコミット。同じコマンドの中でブランチを切り替えているなら通す(例: git switch -c x && git commit)
const commits = /\bgit\b(\s+-C\s+\S+)?\s+commit(?![\w-])/.test(command)
const switches = /\bgit\b(\s+-C\s+\S+)?\s+(switch|checkout)\b/.test(command)
if (commits && !switches && git('branch', '--show-current') === 'main') {
  deny(
    'main に直接コミットしない決まりです(CLAUDE.md)。Issue を作り、`git switch -c <種類>/<Issue 番号>-<説明>` でブランチを切ってからコミットしてください。',
  )
}

const commands = parseCommands(command)

// ---------- 当て済みの migration ----------

const isDirectory = (p) => statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false

// そのコマンドが書き換える(消す・動かす)ファイル
function targetsOf(cmd, cwd) {
  const { name, args } = programOf(cmd)
  const files = args.filter((a) => a && !a.startsWith('-')) // sed -i '' の空の引数は除く
  const inPlace = args.some((a) => /^(--in-place|-(?![MI])[a-zA-Z0]*i)/.test(a)) // sed -i、perl -pi
  if (/^(rm|tee|truncate|unlink)$/.test(name)) return [...cmd.writes, ...files]
  if (name === 'cp' || name === 'mv') {
    const from = files.slice(0, -1)
    const to = files.at(-1) ?? ''
    // フォルダに入れるときは、その中にできるファイルを見る
    const made = isDirectory(path.resolve(cwd, to)) ? from.map((f) => path.join(to, path.basename(f))) : [to]
    return [...cmd.writes, ...made, ...(name === 'mv' ? from : [])]
  }
  if (/^(sed|gsed|perl)$/.test(name) && inPlace) return [...cmd.writes, ...files]
  if (name === 'git' && /^(rm|mv)$/.test(files[0])) return [...cmd.writes, ...files.slice(1)]
  return cmd.writes
}

// 書き換え先が当て済みの migration に当たれば、そのファイルを返す。フォルダごとと、* にも対応する
function hitMigration(target, cwd, applied) {
  const rel = relPath(path.resolve(cwd, target))
  if (rel === null) return undefined
  const pattern = rel
    .replace(/[.+^${}()|\\]/g, '\\$&')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
  let re
  try {
    re = new RegExp(`^${pattern}(/|$)`)
  } catch {
    return undefined // [ ] の組み合わせが読めない
  }
  return applied.find((f) => rel === '' || re.test(f))
}

const applied = appliedMigrations()
let cwd = input.cwd ?? projectDir
for (const cmd of commands) {
  if (cmd.args[0] === 'cd' && cmd.args[1]) cwd = path.resolve(cwd, cmd.args[1])
  for (const target of targetsOf(cmd, cwd)) {
    const hit = hitMigration(target, cwd, applied)
    if (hit) deny(migrationReason(hit))
  }
}

// ---------- 本番 ----------

// 読むだけの SQL か。文字列とコメントを除いてから、1 文ずつ見る
function isReadOnly(sql) {
  const statements = sql
    .replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g, ' ')
    .split(';')
    .filter((s) => s.trim())
  return (
    statements.length > 0 &&
    statements.every(
      (s) =>
        /^\s*(select|with|explain|pragma\s+(table|index)_\w+)\b/i.test(s) &&
        !/\b(insert|update|delete|replace\s+into|drop|alter|create)\b/i.test(s),
    )
  )
}

// 本番に反映するコマンドか(release・deploy と、本番への migration)
function isRelease({ name, args }) {
  if (args.some((a) => /^(--dry-run|--help|-h)$/.test(a))) return false
  const isScript = (a) => /(^|\/)release\.mjs$/.test(a)
  if ((/^(npm|pnpm|yarn)$/.test(name) && args.includes('release')) || (name === 'node' && args.some(isScript)))
    return !args.includes('--status') // 見るだけ
  if (/^(npm|pnpm|yarn)$/.test(name)) return args.includes('deploy') || args.includes('db:migrate:remote')
  if (name !== 'wrangler') return false
  const words = wranglerWords(args)
  return /^(versions )?deploy( |$)/.test(words) || (/^d1 migrations apply( |$)/.test(words) && isRemote(args))
}

const isRemote = (args) => args.some((a) => /^--remote(=true)?$/.test(a))

// wrangler のサブコマンド。前に付く --config x などは除く
function wranglerWords(args) {
  let i = 0
  while (args[i]?.startsWith('-')) i += /^(-c|--config|-e|--env|--cwd|--env-file)$/.test(args[i]) ? 2 : 1
  return args.slice(i).join(' ')
}

for (const cmd of commands) {
  const program = programOf(cmd)
  const { name, args } = program

  if (name === 'wrangler' && /^d1 execute( |$)/.test(wranglerWords(args)) && isRemote(args)) {
    const i = args.indexOf('--command')
    const sql = i >= 0 ? args[i + 1] : args.find((a) => a.startsWith('--command='))?.slice('--command='.length)
    if (!sql || !isReadOnly(sql)) {
      deny(
        '本番の D1 には、--command で読むだけの SQL(SELECT など)しか流さない決まりです(CLAUDE.md)。テーブルやデータの変更は、新しい番号の migration を足してください。',
      )
    }
  }

  if (isRelease(program)) {
    if (switches) {
      deny('ブランチの切り替えと本番への反映は、別のコマンドに分けてください(今のブランチを確かめてから通すため)。')
    }
    const branch = git('branch', '--show-current')
    if (branch !== 'main') {
      deny(`本番への反映は、マージしたあと main で行う決まりです(CLAUDE.md)。今のブランチ: ${branch || '(なし)'}`)
    }
    const dirty = git('status', '--porcelain', '--', ...RELEASE_FILES)
    if (dirty) {
      deny(`コミットしていない変更が本番に出てしまうので止めました。先に PR でマージしてください。\n${dirty}`)
    }
  }
}
