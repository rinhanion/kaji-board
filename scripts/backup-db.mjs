// 本番の D1 を書き出し、Google ドライブの「バックアップ/kaji-board」に残す。依存なし
// 家族の名前と暮らしの記録が入るので、リポジトリ(公開)の中には置かない
// 使い方:
//   npm run db:backup                    書き出す(npm run db:migrate:remote の前にも走る)
//   npm run db:backup -- --install       この Mac で毎週日曜 10:00 に走るようにする(--uninstall でやめる)
// 置き場所を変えるときは、環境変数 KAJI_BACKUP_DIR に入れる
import { execFileSync, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const root = join(import.meta.dirname, '..')
const LABEL = 'local.kaji-board.backup'
const plist = join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`)
const logFile = join(homedir(), 'Library', 'Logs', 'kaji-board-backup.log')

// 置き場所。Google ドライブのフォルダ名にはメールアドレスが入るので、ここには書かずに探す
function backupDir() {
  const dir = process.env.KAJI_BACKUP_DIR || findDrive()
  const rel = relative(root, dir)
  if (!rel.startsWith('..'))
    throw new Error('公開リポジトリの中には書き出せません。KAJI_BACKUP_DIR を外のフォルダにしてください')
  return dir
}

function findDrive() {
  const base = join(homedir(), 'Library', 'CloudStorage')
  const drives = (existsSync(base) ? readdirSync(base) : [])
    .filter((name) => name.startsWith('GoogleDrive-'))
    .flatMap((name) => ['マイドライブ', 'My Drive'].map((my) => join(base, name, my)))
    .filter((dir) => existsSync(dir))
  if (drives.length !== 1) {
    throw new Error(
      `Google ドライブのフォルダが 1 つに決まりません(${drives.length} 個)。KAJI_BACKUP_DIR で指定してください`,
    )
  }
  return join(drives[0], 'バックアップ', 'kaji-board')
}

// 書き出した SQL を、メモリの中の SQLite に読み込んで確かめる。戻せないものを「取れた」としないため
export function verifyDump(sql) {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false })
  try {
    db.exec(sql)
    const broken = db.prepare('PRAGMA foreign_key_check').all()
    if (broken.length > 0) throw new Error(`つながりの切れた行が ${broken.length} 件あります`)
    const count = (table) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n)
    const counts = { members: count('members'), history: count('history'), history_doers: count('history_doers') }
    if (counts.members === 0) throw new Error('家族が 1 人も入っていません')
    return counts
  } finally {
    db.close()
  }
}

function backup() {
  const dir = backupDir()
  const work = mkdtempSync(join(tmpdir(), 'kaji-backup-'))
  try {
    const file = join(work, 'dump.sql')
    const wrangler = join(root, 'node_modules', '.bin', 'wrangler')
    const res = spawnSync(wrangler, ['d1', 'export', 'kaji-board', '--remote', '-y', '--output', file], {
      cwd: root,
      encoding: 'utf8',
      timeout: 120_000,
    })
    // 標準出力には、書き出しを取れる URL(1 時間だけ有効)が入るので、ログに出さない
    if (res.error || res.status !== 0) {
      throw new Error(
        `書き出せませんでした: ${res.error?.message ?? (res.stderr.trim() || `終了コード ${res.status}`)}`,
      )
    }
    const counts = verifyDump(readFileSync(file, 'utf8'))
    // 例: kaji-board-20261212-153000.sql(この Mac の時刻)
    const stamp = new Date().toLocaleString('sv-SE').replace(/[-:]/g, '').replace(' ', '-')
    const dest = join(dir, `kaji-board-${stamp}.sql`)
    mkdirSync(dir, { recursive: true })
    copyFileSync(file, dest)
    const summary = Object.entries(counts).map(([table, n]) => `${table} ${n} 件`)
    console.log(`${stamp} 書き出しました: ${dest}(${summary.join('、')})`)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

// ---------- 自動で走らせる(macOS の launchd) ----------

const launchctl = (...args) => spawnSync('launchctl', args, { encoding: 'utf8' })
const domain = `gui/${process.getuid?.()}`

function uninstall() {
  launchctl('bootout', `${domain}/${LABEL}`)
  rmSync(plist, { force: true })
}

function install() {
  uninstall()
  const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  // launchd の PATH には Homebrew の node が無いので、今の node のフォルダを足す
  const env = { PATH: [dirname(process.execPath), '/opt/homebrew/bin', '/usr/bin', '/bin'].join(delimiter) }
  if (process.env.KAJI_BACKUP_DIR) env.KAJI_BACKUP_DIR = process.env.KAJI_BACKUP_DIR
  const program = [
    '/usr/bin/env',
    'node',
    '--disable-warning=ExperimentalWarning',
    join(root, 'scripts', 'backup-db.mjs'),
    '--scheduled',
  ]
  mkdirSync(dirname(plist), { recursive: true })
  writeFileSync(
    plist,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>${program.map((a) => `<string>${xml(a)}</string>`).join('')}</array>
  <key>EnvironmentVariables</key>
  <dict>${Object.entries(env)
    .map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`)
    .join('')}</dict>
  <key>StartCalendarInterval</key>
  <dict><key>Weekday</key><integer>0</integer><key>Hour</key><integer>10</integer><key>Minute</key><integer>0</integer></dict>
  <key>StandardOutPath</key><string>${xml(logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(logFile)}</string>
</dict>
</plist>
`,
  )
  const res = launchctl('bootstrap', domain, plist)
  if (res.status !== 0) throw new Error(`自動で走るように設定できませんでした: ${res.stderr.trim()}`)
  console.log(`毎週日曜 10:00 に書き出します(スリープ中なら、次に開いたとき)。記録: ${logFile}`)
}

// 自動で走って失敗したときは、ログを見なくても気づけるように通知を出す
function notify(message) {
  const script = `display notification ${JSON.stringify(message.slice(0, 150))} with title "今日の家事: バックアップ失敗"`
  execFileSync('osascript', ['-e', script], { stdio: 'ignore' })
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  try {
    if (process.argv.includes('--install')) install()
    else if (process.argv.includes('--uninstall')) uninstall()
    else backup()
  } catch (e) {
    console.error(`${new Date().toLocaleString('sv-SE')} 失敗: ${e.message}`)
    if (process.argv.includes('--scheduled')) notify(e.message)
    process.exitCode = 1
  }
}
