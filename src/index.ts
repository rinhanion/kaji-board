import { Hono } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'

type Bindings = {
  DB: D1Database
  FAMILY_PASSPHRASE: string
}

const AUTH_COOKIE = 'kaji_auth'
const TITLE_MAX = 40
const REORDER_MAX = 200 // 並べ替えで 1 回に受け取る家事の数(1 件ずつの UPDATE をまとめて流すので、際限なく受けない)
// 買い物メモに入れられる、まだ買っていない品の数
const SHOPPING_MAX = 50
const NAME_MAX = 12
// 家族の色の数。色は 1〜COLOR_COUNT の番号で持つ(0 は消した家族・だれか)
const COLOR_COUNT = 6
// 1 ポイントが何円か。設定で変えられる(meta の yen_per_point)
const YEN_DEFAULT = 10
const YEN_MAX = 1000

// 本番のログ(Workers Logs)に 1 件出す。見方は README の「ログの見方」。
// 合言葉・Cookie・家族の名前・家事や品の名前は入れない
function log(event: string, fields: Record<string, unknown>) {
  console.log({ event, ...fields })
}
function logError(event: string, e: unknown, fields: Record<string, unknown>) {
  const error = e instanceof Error ? { error: e.message, stack: e.stack } : { error: String(e) }
  console.error({ event, ...fields, ...error })
}

// 家事の「日付」。JST の 4:00 で日が変わる(JST = UTC+9、そこから 4 時間戻す)
export function boardDate(now = Date.now()): string {
  return new Date(now + (9 - 4) * 3600_000).toISOString().slice(0, 10)
}

// 全角・半角の違いや前後の空白で合言葉がずれないようにそろえる
function normalize(s: string): string {
  return s.normalize('NFKC').trim()
}

// Cookie に入れる値。合言葉そのものではなく、合言葉を鍵にした HMAC を入れる。
// 合言葉を変えると全端末の Cookie が無効になる
async function authToken(passphrase: string): Promise<string> {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(normalize(passphrase)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode('kaji-board-auth-v1')))
  return btoa(String.fromCharCode(...sig))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

// 今の家事を、?1 の日付で history に写す文(やった人と「ありがとう」も。同じ家事をもう一度写したら上書き)。
// which は写す家事 t を選ぶ条件。もう消した家事の記録には触らない
function archiveSql(which: string): string[] {
  const people = (from: string, to: string) => [
    `DELETE FROM ${to} WHERE history_id IN (
       SELECT h.id FROM history h JOIN tasks t ON t.id = h.task_id WHERE h.date = ?1 AND ${which})`,
    `INSERT INTO ${to} (history_id, member_id, name)
     SELECT h.id, m.id, m.name
     FROM ${from} d JOIN members m ON m.id = d.member_id JOIN tasks t ON t.id = d.task_id
       JOIN history h ON h.date = ?1 AND h.task_id = t.id
     WHERE ${which}`,
  ]
  return [
    `INSERT INTO history (date, task_id, title, kind, sort, created_at, done_at)
     SELECT ?1, t.id, t.title, t.kind, t.sort, t.created_at, t.done_at FROM tasks t
     WHERE ${which}
     ON CONFLICT (date, task_id) DO UPDATE SET title = excluded.title, done_at = excluded.done_at`,
    ...people('task_doers', 'history_doers'),
    ...people('task_thanks', 'history_thanks'),
  ]
}

// 前の日(from)の家事を history に写し、毎日の家事のチェックを外し、今日だけのタスクを消して、board_date を to に進める。
// 毎日の家事の担当(owner_id)はそのまま。from が無ければ(はじめて動かすとき)写さない。
// ぜんぶを 1 つの batch(1 トランザクション)で行うので、途中で失敗したら何も変わらず、次のアクセスや Cron でやり直せる。
// どの文も board_date がまだ from のときだけ効く。board_date は最後に進めるので、同時に走っても 2 つ目は何もしない。
// 返すのは記録に写した家事の数。ほかのリクエストが先に済ませていたら null
async function resetBoard(db: D1Database, from: string | null, to: string): Promise<number | null> {
  const stillFrom = "(SELECT value FROM meta WHERE key = 'board_date') IS ?1"
  const clear = [
    `DELETE FROM task_doers WHERE ${stillFrom}`,
    `DELETE FROM task_thanks WHERE ${stillFrom}`,
    `UPDATE tasks SET done_at = NULL WHERE kind = 'daily' AND ${stillFrom}`,
    `DELETE FROM tasks WHERE kind = 'once' AND ${stillFrom}`,
  ]
  const results = await db.batch([
    ...[...(from === null ? [] : archiveSql(stillFrom)), ...clear].map((sql) => db.prepare(sql).bind(from)),
    db
      .prepare(
        `INSERT INTO meta (key, value) SELECT 'board_date', ?2 WHERE ${stillFrom}
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .bind(from, to),
  ])
  if (!results.at(-1)?.meta.changes) return null
  return from === null ? 0 : results[0].meta.changes // archiveSql の 1 つ目が、history に写す文
}

// 日付が変わっていたらリセットする。Cron が動かなかった日も、最初のアクセスで追いつく。
// 結果はログに出す(by: どちらで動いたか)。アクセスのたびに呼ぶので、何もしなかったときに出すのは Cron だけ
async function ensureToday(db: D1Database, by: 'cron' | 'access') {
  const today = boardDate()
  const row = await db.prepare("SELECT value FROM meta WHERE key = 'board_date'").first<{ value: string }>()
  const prev = row?.value ?? null
  // 4:00 をまたいだ遅いリクエストが、日付を前の日に戻さないように、進むときだけ行う
  let archived: number | null = null
  if (prev === null || prev < today) {
    try {
      archived = await resetBoard(db, prev, today)
    } catch (e) {
      logError('reset_failed', e, { by, from: prev, to: today })
      throw e
    }
  }
  if (archived !== null) log('reset', { by, from: prev, to: today, archived })
  else if (by === 'cron') log('reset_skipped', { by, date: today }) // その日の最初のアクセスで済んでいた
}

type Doer = { taskId: number; id: number; name: string; color: number }

// 家事ごとに、やった人の一覧 doers と、「ありがとう」を送った人の一覧 thanks を付ける
function withDoers(tasks: unknown[], doers: unknown[], thanks: unknown[]) {
  const of = (rows: unknown[], taskId: number) =>
    (rows as Doer[]).filter((d) => d.taskId === taskId).map(({ id, name, color }) => ({ id, name, color }))
  return (tasks as { id: number }[]).map((t) => ({ ...t, doers: of(doers, t.id), thanks: of(thanks, t.id) }))
}

// ---------- ポイント ----------

// 家事を 1 回やると +1(一緒にやったら、それぞれ +1)、「ありがとう」を 1 つもらうと +1。
// 記録から毎回数える(今日の分も入れる)。数えるのは今いる家族だけ
async function getPoints(db: D1Database) {
  // ?1 以降の日付だけ数える(今月ためた分に使う)。今日の分はいつも入れる
  const chores = (from: string) =>
    `(SELECT COUNT(*) FROM history_doers d JOIN history h ON h.id = d.history_id
       WHERE d.member_id = m.id AND h.done_at IS NOT NULL AND h.date >= ${from})
     + (SELECT COUNT(*) FROM task_doers d JOIN tasks t ON t.id = d.task_id WHERE d.member_id = m.id AND t.done_at IS NOT NULL)`
  const thanks = (from: string) =>
    `(SELECT COUNT(*) FROM history_thanks x JOIN history_doers d ON d.history_id = x.history_id JOIN history h ON h.id = x.history_id
       WHERE d.member_id = m.id AND h.done_at IS NOT NULL AND h.date >= ${from})
     + (SELECT COUNT(*) FROM task_thanks x JOIN task_doers d ON d.task_id = x.task_id JOIN tasks t ON t.id = x.task_id
       WHERE d.member_id = m.id AND t.done_at IS NOT NULL)`
  const [rows, yen] = await db.batch([
    db
      .prepare(
        `SELECT m.id, m.name, m.color, ${chores("''")} AS chores, ${thanks("''")} AS thanks,
           ${chores('?1')} + ${thanks('?1')} AS month,
           (SELECT COALESCE(SUM(u.points), 0) FROM point_uses u WHERE u.member_id = m.id AND u.canceled_at IS NULL) AS used
         FROM members m ORDER BY m.sort, m.id`,
      )
      .bind(`${boardDate().slice(0, 7)}-01`),
    db.prepare("SELECT value FROM meta WHERE key = 'yen_per_point'"),
  ])
  type Row = { id: number; name: string; color: number; chores: number; thanks: number; month: number; used: number }
  return {
    yenPerPoint: Number((yen.results[0] as { value: string } | undefined)?.value) || YEN_DEFAULT,
    // balance は使えるポイント。使ったあとにチェックを外すと、0 より小さくなることもある
    points: (rows.results as Row[]).map((r) => ({ ...r, balance: r.chores + r.thanks - r.used })),
  }
}

// 今日の一覧に出る(操作できる)品の条件。?1 = boardDate()
const SHOPPING_VISIBLE = '(s.bought_at IS NULL OR s.bought_date = ?1)'

type ShoppingRow = {
  id: number
  name: string
  createdAt: number
  boughtAt: number | null
  addedId: number | null
  addedName: string | null
  addedColor: number | null
  boughtId: number | null
  boughtName: string | null
  boughtColor: number | null
}

// 書いた人・買った人。名前なし・消した家族は null(今の名前と色で出す)
function personOf(id: number | null, name: string | null, color: number | null) {
  return id != null && name != null ? { id, name, color: color ?? 0 } : null
}

type TaskRow = { ownerId: number | null; ownerName: string | null; ownerColor: number | null }

// today は家事の日付。操作と同じ日付で一覧を返したいときに渡す
async function getBoard(db: D1Database, today = boardDate()) {
  const thisMonth = today.slice(0, 7)
  const prevMonth = shiftMonth(thisMonth, -1)
  const [members, tasks, doers, thanks, shopping, letter] = await db.batch([
    db.prepare('SELECT id, name, color FROM members ORDER BY sort, id'),
    // 担当は今の家族の名前と色で出す(担当なし・今日だけのタスクは null)
    db.prepare(
      `SELECT t.id, t.title, t.kind, t.sort, t.done_at AS doneAt, t.created_at AS createdAt,
         o.id AS ownerId, o.name AS ownerName, o.color AS ownerColor
       FROM tasks t LEFT JOIN members o ON o.id = t.owner_id
       ORDER BY t.kind = 'once', t.sort, t.id`,
    ),
    db.prepare(
      `SELECT d.task_id AS taskId, m.id, m.name, m.color
       FROM task_doers d JOIN members m ON m.id = d.member_id ORDER BY m.sort, m.id`,
    ),
    db.prepare(
      `SELECT d.task_id AS taskId, m.id, m.name, m.color
       FROM task_thanks d JOIN members m ON m.id = d.member_id ORDER BY m.sort, m.id`,
    ),
    // 買い物メモ: まだ買っていない品と、今日(家事の日付)買った品。まだの品が上、どちらも書いた順
    db
      .prepare(
        `SELECT s.id, s.name, s.created_at AS createdAt, s.bought_at AS boughtAt,
           a.id AS addedId, a.name AS addedName, a.color AS addedColor,
           b.id AS boughtId, b.name AS boughtName, b.color AS boughtColor
         FROM shopping_items s
         LEFT JOIN members a ON a.id = s.added_by
         LEFT JOIN members b ON b.id = s.bought_by
         WHERE ${SHOPPING_VISIBLE}
         ORDER BY s.bought_at IS NOT NULL, s.id`,
      )
      .bind(today),
    // ありがとう通信のお知らせ: 前の月に記録が 1 件でもあるか(索引で 1 行見るだけ)
    db
      .prepare('SELECT EXISTS (SELECT 1 FROM history WHERE date >= ?1 AND date < ?2) AS has')
      .bind(`${prevMonth}-01`, `${thisMonth}-01`),
  ])
  return {
    date: today,
    // お知らせを出す号の月。前の月に記録が無ければ null(件数や名前は入れない)
    letterMonth: (letter.results[0] as { has: number } | undefined)?.has ? prevMonth : null,
    members: members.results,
    tasks: withDoers(
      (tasks.results as TaskRow[]).map(({ ownerId, ownerName, ownerColor, ...t }) => ({
        ...t,
        owner: personOf(ownerId, ownerName, ownerColor),
      })),
      doers.results,
      thanks.results,
    ),
    shopping: (shopping.results as ShoppingRow[]).map((r) => ({
      id: r.id,
      name: r.name,
      createdAt: r.createdAt,
      boughtAt: r.boughtAt,
      addedBy: personOf(r.addedId, r.addedName, r.addedColor),
      boughtBy: personOf(r.boughtId, r.boughtName, r.boughtColor),
    })),
    ...(await getPoints(db)),
  }
}

// やった人の id。古い画面が送ってくる memberId(1 人)も受ける
function memberIdsOf(body: { memberIds?: unknown; memberId?: unknown }): number[] {
  const raw = Array.isArray(body.memberIds) ? body.memberIds : [body.memberId]
  return [...new Set(raw.map(Number).filter((n) => Number.isInteger(n) && n > 0))]
}

// 完了にする。reassign なら、やった人を入れ替える(完了済みなら時刻はそのまま)。
// そうでなければ未完了のときだけ完了にし、やった人も付ける(先にチェックした人を優先)
async function checkTask(
  db: D1Database,
  target: 'tasks' | 'history',
  id: number,
  memberIds: number[],
  reassign: boolean,
) {
  const now = Date.now()
  const [doers, key, cols, vals] =
    target === 'tasks'
      ? ['task_doers', 'task_id', 'member_id', 'm.id']
      : ['history_doers', 'history_id', 'member_id, name', 'm.id, m.name']
  const thanks = target === 'tasks' ? 'task_thanks' : 'history_thanks'
  const inserts = memberIds.map((m) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO ${doers} (${key}, ${cols})
         SELECT t.id, ${vals} FROM ${target} t, members m WHERE t.id = ?1 AND m.id = ?2`,
      )
      .bind(id, m),
  )
  if (reassign) {
    await db.batch([
      db.prepare(`UPDATE ${target} SET done_at = COALESCE(done_at, ?2) WHERE id = ?1`).bind(id, now),
      db.prepare(`DELETE FROM ${doers} WHERE ${key} = ?1`).bind(id),
      ...inserts,
      // やった人になった人の「ありがとう」は消す。やった人がいなくなったら、ぜんぶ消す
      db
        .prepare(
          `DELETE FROM ${thanks} WHERE ${key} = ?1 AND (
             member_id IN (SELECT member_id FROM ${doers} WHERE ${key} = ?1)
             OR NOT EXISTS (SELECT 1 FROM ${doers} WHERE ${key} = ?1))`,
        )
        .bind(id),
    ])
    return
  }
  // 完了にできたとき(先にだれも完了にしていなかったとき)だけ、やった人を付ける
  const done = await db
    .prepare(`UPDATE ${target} SET done_at = ?2 WHERE id = ?1 AND done_at IS NULL RETURNING id`)
    .bind(id, now)
    .first()
  if (done && inserts.length) await db.batch(inserts)
}

// 「ありがとう」を付ける・外す。付けられるのは、完了していて、やった人がいて、自分がやっていない家事だけ。
// 付けられないときは理由を返す
async function setThanks(
  db: D1Database,
  target: 'tasks' | 'history',
  id: number,
  memberId: number,
  on: boolean,
): Promise<string | null> {
  const [doers, thanks, key, cols, vals] =
    target === 'tasks'
      ? ['task_doers', 'task_thanks', 'task_id', 'member_id', 'm.id']
      : ['history_doers', 'history_thanks', 'history_id', 'member_id, name', 'm.id, m.name']
  if (!on) {
    await db.prepare(`DELETE FROM ${thanks} WHERE ${key} = ?1 AND member_id = ?2`).bind(id, memberId).run()
    return null
  }
  const row = await db
    .prepare(
      `SELECT t.done_at AS doneAt,
         EXISTS (SELECT 1 FROM members m WHERE m.id = ?2) AS member,
         (SELECT COUNT(*) FROM ${doers} d WHERE d.${key} = t.id) AS doers,
         EXISTS (SELECT 1 FROM ${doers} d WHERE d.${key} = t.id AND d.member_id = ?2) AS mine
       FROM ${target} t WHERE t.id = ?1`,
    )
    .bind(id, memberId)
    .first<{ doneAt: number | null; member: number; doers: number; mine: number }>()
  if (!row) return '家事が見つかりません'
  if (!row.member) return '名前を選んでください'
  if (!row.doneAt || !row.doers) return '「ありがとう」は、だれかが完了にした家事に送れます'
  if (row.mine) return '自分がやった家事には送れません'
  await db
    .prepare(`INSERT OR IGNORE INTO ${thanks} (${key}, ${cols}) SELECT ?1, ${vals} FROM members m WHERE m.id = ?2`)
    .bind(id, memberId)
    .run()
  return null
}

function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim().replace(/\s+/g, ' ')
  if (!s || [...s].length > max) return null
  return s
}

const app = new Hono<{ Bindings: Bindings }>()

app.post('/api/login', async (c) => {
  const expected = c.env.FAMILY_PASSPHRASE
  if (!expected) return c.json({ error: '合言葉がサーバーに設定されていません' }, 500)
  const body = await c.req.json<{ passphrase?: string }>().catch(() => ({}) as { passphrase?: string })
  const token = await authToken(body.passphrase ?? '')
  if (!sameString(token, await authToken(expected))) {
    // 総当たりを少しだけ遅らせる
    await new Promise((r) => setTimeout(r, 800))
    return c.json({ error: '合言葉がちがいます' }, 401)
  }
  setCookie(c, AUTH_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'Lax',
    secure: new URL(c.req.url).protocol === 'https:',
    maxAge: 400 * 24 * 3600, // ブラウザが許す最長(約 400 日)
  })
  return c.json({ ok: true })
})

// /api/login 以外は合言葉の Cookie が必要
app.use('/api/*', async (c, next) => {
  const cookie = getCookie(c, AUTH_COOKIE) ?? ''
  if (!c.env.FAMILY_PASSPHRASE || !sameString(cookie, await authToken(c.env.FAMILY_PASSPHRASE))) {
    return c.json({ error: 'unauthorized' }, 401)
  }
  await ensureToday(c.env.DB, 'access')
  await next()
})

app.get('/api/board', async (c) => c.json(await getBoard(c.env.DB)))

type CheckBody = { memberIds?: unknown; memberId?: unknown; reassign?: boolean }

// タップは自分 1 人で完了。長押しの「だれが やった?」は reassign で、選んだ人たちに入れ替える
app.post('/api/tasks/:id/check', async (c) => {
  const body = await c.req.json<CheckBody>().catch(() => ({}) as CheckBody)
  const db = c.env.DB
  await checkTask(db, 'tasks', Number(c.req.param('id')), memberIdsOf(body), !!body.reassign)
  return c.json(await getBoard(db))
})

app.post('/api/tasks/:id/uncheck', async (c) => {
  const id = Number(c.req.param('id'))
  const db = c.env.DB
  await db.batch([
    db.prepare('UPDATE tasks SET done_at = NULL WHERE id = ?1').bind(id),
    db.prepare('DELETE FROM task_doers WHERE task_id = ?1').bind(id),
    db.prepare('DELETE FROM task_thanks WHERE task_id = ?1').bind(id),
  ])
  return c.json(await getBoard(db))
})

type ThanksBody = { memberId?: unknown; on?: unknown }

// 完了した家事に「ありがとう」を付ける(on: false で外す)
app.post('/api/tasks/:id/thanks', async (c) => {
  const body = await c.req.json<ThanksBody>().catch(() => ({}) as ThanksBody)
  const db = c.env.DB
  const error = await setThanks(db, 'tasks', Number(c.req.param('id')), Number(body.memberId), body.on !== false)
  if (error) return c.json({ error }, 400)
  return c.json(await getBoard(db))
})

app.post('/api/tasks', async (c) => {
  const body = await c.req.json<{ title?: string; kind?: string }>().catch(() => ({}) as Record<string, string>)
  const title = cleanText(body.title, TITLE_MAX)
  const kind = body.kind === 'daily' ? 'daily' : 'once'
  if (!title) return c.json({ error: `1〜${TITLE_MAX}文字で入力してください` }, 400)
  await c.env.DB.prepare(
    'INSERT INTO tasks (title, kind, sort, created_at) VALUES (?1, ?2, (SELECT COALESCE(MAX(sort), 0) + 1 FROM tasks WHERE kind = ?2), ?3)',
  )
    .bind(title, kind, Date.now())
    .run()
  return c.json(await getBoard(c.env.DB))
})

app.patch('/api/tasks/:id', async (c) => {
  const body = await c.req.json<{ title?: string }>().catch(() => ({}) as { title?: string })
  const title = cleanText(body.title, TITLE_MAX)
  if (!title) return c.json({ error: `1〜${TITLE_MAX}文字で入力してください` }, 400)
  await c.env.DB.prepare('UPDATE tasks SET title = ?1 WHERE id = ?2')
    .bind(title, Number(c.req.param('id')))
    .run()
  return c.json(await getBoard(c.env.DB))
})

// 毎日の家事の担当を、その家族にする(担当は 1 人だけなので、ほかの人なら入れ替わる)
app.post('/api/tasks/:id/owner', async (c) => {
  const body = await c.req.json<{ memberId?: unknown }>().catch(() => ({}) as { memberId?: unknown })
  const id = Number(c.req.param('id'))
  const db = c.env.DB
  const task = await db.prepare('SELECT kind FROM tasks WHERE id = ?1').bind(id).first<{ kind: string }>()
  if (!task) return c.json({ error: '家事が見つかりません' }, 404)
  if (task.kind !== 'daily') return c.json({ error: '担当は毎日の家事にだけ付けられます' }, 400)
  const memberId = memberIdOf(body)
  const member = memberId && (await db.prepare('SELECT id FROM members WHERE id = ?1').bind(memberId).first())
  if (!member) return c.json({ error: '担当にする家族を選んでください' }, 400)
  // 家族の id は副問い合わせで入れる(あいだに消されても、外部キーの違反にならず担当なしになる)
  await db
    .prepare("UPDATE tasks SET owner_id = (SELECT id FROM members WHERE id = ?2) WHERE id = ?1 AND kind = 'daily'")
    .bind(id, memberId)
    .run()
  return c.json(await getBoard(db))
})

// 担当を外す。担当がいない・無い家事でも、外れた結果にはなっているので 200
app.delete('/api/tasks/:id/owner', async (c) => {
  const db = c.env.DB
  await db
    .prepare('UPDATE tasks SET owner_id = NULL WHERE id = ?1')
    .bind(Number(c.req.param('id')))
    .run()
  return c.json(await getBoard(db))
})

// 完了にした毎日の家事は、今日の記録に写してから消す(朝のリセットを待つと、もう無いので写らない)。
// 今日だけのタスクは、まちがえて足したものを消す操作なので写さない
app.delete('/api/tasks/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const db = c.env.DB
  await db.batch([
    ...archiveSql("t.id = ?2 AND t.kind = 'daily' AND t.done_at IS NOT NULL").map((sql) =>
      db.prepare(sql).bind(boardDate(), id),
    ),
    db.prepare('DELETE FROM tasks WHERE id = ?1').bind(id),
  ])
  return c.json(await getBoard(db))
})

// 毎日の家事の並び順。ids の順に sort を振り直す
app.post('/api/tasks/reorder', async (c) => {
  const body = await c.req.json<{ ids?: unknown } | null>().catch(() => null)
  const ids = body?.ids
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > REORDER_MAX ||
    !ids.every((id) => Number.isSafeInteger(id) && id > 0)
  )
    return c.json({ error: '並び順を受け取れませんでした' }, 400)
  const db = c.env.DB
  await db.batch(
    ids.map((id: number, i) =>
      db.prepare("UPDATE tasks SET sort = ?1 WHERE id = ?2 AND kind = 'daily'").bind(i + 1, id),
    ),
  )
  return c.json(await getBoard(db))
})

// ---------- 買い物メモ ----------

// 同じ品か見る鍵の重複。部分ユニークインデックスにぶつかったとき
const isUnique = (e: unknown) => String((e as Error)?.message ?? e).includes('UNIQUE constraint failed')

// 同じ鍵の、まだ買っていない品の id
async function unboughtIdOf(db: D1Database, key: string): Promise<number | null> {
  const row = await db
    .prepare('SELECT id FROM shopping_items WHERE name_key = ?1 AND bought_at IS NULL')
    .bind(key)
    .first<{ id: number }>()
  return row?.id ?? null
}

type ShoppingBody = { name?: unknown; memberId?: unknown; reassign?: unknown }

// その端末で選んでいる名前(担当では、担当にする家族)の id。数でなければ名前なし
function memberIdOf(body: { memberId?: unknown }): number | null {
  return typeof body.memberId === 'number' && Number.isInteger(body.memberId) && body.memberId > 0
    ? body.memberId
    : null
}

// 品を足す。書いた人は、その端末で選んでいる名前(無い・いない家族なら NULL)
app.post('/api/shopping', async (c) => {
  const body = await c.req.json<ShoppingBody>().catch(() => ({}) as ShoppingBody)
  const name = cleanText(body.name, TITLE_MAX)
  if (!name) return c.json({ error: `1〜${TITLE_MAX}文字で入力してください` }, 400)
  const key = normalize(name)
  const db = c.env.DB
  const row = await db
    .prepare('SELECT COUNT(*) AS count FROM shopping_items WHERE bought_at IS NULL')
    .first<{ count: number }>()
  if ((row?.count ?? 0) >= SHOPPING_MAX)
    return c.json({ error: 'メモがいっぱいです。買ったものや要らないものを消してください' }, 400)
  const memberId = memberIdOf(body)
  // 同じ品名のまだの品があれば、部分ユニークインデックスにぶつかる(ほかの端末と同時に足したときも同じ)
  try {
    await db
      .prepare(
        `INSERT INTO shopping_items (name, name_key, created_at, added_by, added_by_name)
         VALUES (?1, ?2, ?3, (SELECT id FROM members WHERE id = ?4), (SELECT name FROM members WHERE id = ?4))`,
      )
      .bind(name, key, Date.now(), memberId)
      .run()
  } catch (e) {
    if (!isUnique(e)) throw e
    return c.json({ error: 'もうあります', existingId: await unboughtIdOf(db, key) }, 409)
  }
  return c.json(await getBoard(db))
})

// 買った ○ を付ける。タップはまだの品だけ(先に付けた人を優先)。
// 長押しの「だれが買った?」は reassign で、今日買った品なら買った人だけ入れ替える
app.post('/api/shopping/:id/buy', async (c) => {
  const body = await c.req.json<ShoppingBody>().catch(() => ({}) as ShoppingBody)
  const id = Number(c.req.param('id'))
  const db = c.env.DB
  const today = boardDate()
  const item = await db
    .prepare(`SELECT s.id FROM shopping_items s WHERE s.id = ?2 AND ${SHOPPING_VISIBLE}`)
    .bind(today, id)
    .first()
  if (!item) return c.json({ error: 'この品はもう一覧にありません' }, 404)
  const memberId = memberIdOf(body)
  const who = `bought_by = (SELECT id FROM members WHERE id = ?3), bought_by_name = (SELECT name FROM members WHERE id = ?3)`
  if (body.reassign === true) {
    const member = memberId && (await db.prepare('SELECT id FROM members WHERE id = ?1').bind(memberId).first())
    if (!member) return c.json({ error: '買った人を選んでください' }, 400)
    await db
      .prepare(
        `UPDATE shopping_items SET bought_at = COALESCE(bought_at, ?4), bought_date = COALESCE(bought_date, ?1), ${who} WHERE id = ?2`,
      )
      .bind(today, id, memberId, Date.now())
      .run()
  } else {
    await db
      .prepare(`UPDATE shopping_items SET bought_at = ?4, bought_date = ?1, ${who} WHERE id = ?2 AND bought_at IS NULL`)
      .bind(today, id, memberId, Date.now())
      .run()
  }
  return c.json(await getBoard(db, today))
})

// 今日買った品を、まだ買っていないに戻す。同じ品名のまだの品があれば戻さない
app.post('/api/shopping/:id/unbuy', async (c) => {
  const id = Number(c.req.param('id'))
  const db = c.env.DB
  const item = await db
    .prepare(
      `SELECT s.name_key AS key, s.bought_at AS boughtAt FROM shopping_items s WHERE s.id = ?2 AND ${SHOPPING_VISIBLE}`,
    )
    .bind(boardDate(), id)
    .first<{ key: string; boughtAt: number | null }>()
  if (!item) return c.json({ error: 'この品はもう一覧にありません' }, 404)
  if (item.boughtAt != null) {
    const existingId = await unboughtIdOf(db, item.key)
    if (existingId != null) return c.json({ error: 'もうあります', existingId }, 409)
    try {
      await db
        .prepare(
          'UPDATE shopping_items SET bought_at = NULL, bought_date = NULL, bought_by = NULL, bought_by_name = NULL WHERE id = ?1',
        )
        .bind(id)
        .run()
    } catch (e) {
      if (!isUnique(e)) throw e
      return c.json({ error: 'もうあります', existingId: await unboughtIdOf(db, item.key) }, 409)
    }
  }
  return c.json(await getBoard(db))
})

// まだ買っていない品だけ消す。買った品は記録として残す
app.delete('/api/shopping/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const db = c.env.DB
  const row = await db
    .prepare('SELECT bought_at AS boughtAt FROM shopping_items WHERE id = ?1')
    .bind(id)
    .first<{ boughtAt: number | null }>()
  if (row && row.boughtAt != null) return c.json({ error: '買った品は消せません。○ を外してから消してください' }, 400)
  await db.prepare('DELETE FROM shopping_items WHERE id = ?1 AND bought_at IS NULL').bind(id).run()
  return c.json(await getBoard(db))
})

// ---------- 過去の日 ----------

// 画面でさかのぼれる日数
const HISTORY_DAYS = 7

// 見られる過去の日付か(昨日〜7 日前)
function pastDateOk(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
  const oldest = boardDate(Date.now() - HISTORY_DAYS * 86400_000)
  return date >= oldest && date < boardDate()
}

async function getHistory(db: D1Database, date: string) {
  const people = (table: string) =>
    db
      .prepare(
        `SELECT d.history_id AS taskId, d.member_id AS id, COALESCE(m.name, d.name) AS name, COALESCE(m.color, 0) AS color
         FROM ${table} d JOIN history h ON h.id = d.history_id LEFT JOIN members m ON m.id = d.member_id
         WHERE h.date = ?1 ORDER BY m.sort IS NULL, m.sort, d.member_id`,
      )
      .bind(date)
  const [tasks, doers, thanks] = await db.batch([
    db
      .prepare(
        `SELECT id, title, kind, sort, done_at AS doneAt, created_at AS createdAt
         FROM history WHERE date = ?1 ORDER BY kind = 'once', sort, id`,
      )
      .bind(date),
    // 消された家族は、写しておいた名前で出す(色は 0)
    people('history_doers'),
    people('history_thanks'),
  ])
  return { past: { date, tasks: withDoers(tasks.results, doers.results, thanks.results) } }
}

// 書き換える記録の日付。見られない日の記録なら null
async function historyDate(db: D1Database, id: number): Promise<string | null> {
  const row = await db.prepare('SELECT date FROM history WHERE id = ?1').bind(id).first<{ date: string }>()
  return row && pastDateOk(row.date) ? row.date : null
}

app.get('/api/history/:date', async (c) => {
  const date = c.req.param('date')
  if (!pastDateOk(date)) return c.json({ error: `見られるのは ${HISTORY_DAYS} 日前までです` }, 400)
  return c.json(await getHistory(c.env.DB, date))
})

// 過去の日の家事を完了にする。中身は /api/tasks/:id/check と同じ
app.post('/api/history/:id/check', async (c) => {
  const body = await c.req.json<CheckBody>().catch(() => ({}) as CheckBody)
  const id = Number(c.req.param('id'))
  const db = c.env.DB
  const date = await historyDate(db, id)
  if (!date) return c.json({ error: `書き換えられるのは ${HISTORY_DAYS} 日前までです` }, 400)
  await checkTask(db, 'history', id, memberIdsOf(body), !!body.reassign)
  return c.json(await getHistory(db, date))
})

app.post('/api/history/:id/uncheck', async (c) => {
  const id = Number(c.req.param('id'))
  const db = c.env.DB
  const date = await historyDate(db, id)
  if (!date) return c.json({ error: `書き換えられるのは ${HISTORY_DAYS} 日前までです` }, 400)
  await db.batch([
    db.prepare('UPDATE history SET done_at = NULL WHERE id = ?1').bind(id),
    db.prepare('DELETE FROM history_doers WHERE history_id = ?1').bind(id),
    db.prepare('DELETE FROM history_thanks WHERE history_id = ?1').bind(id),
  ])
  return c.json(await getHistory(db, date))
})

app.post('/api/history/:id/thanks', async (c) => {
  const body = await c.req.json<ThanksBody>().catch(() => ({}) as ThanksBody)
  const id = Number(c.req.param('id'))
  const db = c.env.DB
  const date = await historyDate(db, id)
  if (!date) return c.json({ error: `書き換えられるのは ${HISTORY_DAYS} 日前までです` }, 400)
  const error = await setThanks(db, 'history', id, Number(body.memberId), body.on !== false)
  if (error) return c.json({ error }, 400)
  return c.json(await getHistory(db, date))
})

// ---------- 集計 ----------

// 集計する期間。数字は昨日までの日数、all は記録のある最初の日から
const STATS_RANGES: Record<string, number | null> = { '7': 7, '30': 30, all: null }

// 消された家族の写し(member_id 0)は、名前ごとに別の人として数える
const DOER_KEY = 'd.member_id, CASE WHEN d.member_id = 0 THEN d.name END'

// 分担の数。完了した家事 1 件を、記録されたやった人の数で分ける(消された家族も 1 人と数える)
const SHARE = 'SUM(1.0 / (SELECT COUNT(*) FROM history_doers n WHERE n.history_id = d.history_id))'

// 分担の数を小数第 1 位までに丸める。0 より大きいのに 0 になるときは 0.1 にする(やったのに 0 に見えないように)
function roundShare(x: number) {
  const r = Math.round(x * 10 + 1e-9) / 10
  return x > 0 && r === 0 ? 0.1 : r
}

// history を期間で集計する。今日の分(その日のうちに消した家事だけ、先に入っている)は含めない
async function getStats(db: D1Database, days: number | null) {
  const to = boardDate() // この日は含めない
  const from = days ? boardDate(Date.now() - days * 86400_000) : '0000-01-01'
  const range = 'h.date >= ?1 AND h.date < ?2'
  const noDoer = 'h.done_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM history_doers x WHERE x.history_id = h.id)'
  const [summary, perDay, chores, people, choreDoers] = await db.batch([
    db
      .prepare(
        `SELECT COUNT(DISTINCT h.date) AS days, COUNT(*) AS total, COUNT(h.done_at) AS done,
           COALESCE(SUM(h.kind = 'once'), 0) AS onceTotal,
           COALESCE(SUM(h.kind = 'once' AND h.done_at IS NOT NULL), 0) AS onceDone,
           COALESCE(SUM(${noDoer}), 0) AS unknown,
           (SELECT MIN(date) FROM history) AS firstDate
         FROM history h WHERE ${range}`,
      )
      .bind(from, to),
    db
      .prepare(
        `SELECT h.date, COUNT(*) AS total, COUNT(h.done_at) AS done FROM history h WHERE ${range} GROUP BY h.date ORDER BY h.date`,
      )
      .bind(from, to),
    // 毎日の家事ごと。名前は今の名前、消されていれば最後に記録した名前
    db
      .prepare(
        `SELECT h.task_id AS id,
           COALESCE(t.title, (SELECT y.title FROM history y WHERE y.task_id = h.task_id ORDER BY y.date DESC LIMIT 1)) AS title,
           t.id IS NULL AS deleted, COUNT(*) AS total, COUNT(h.done_at) AS done, COALESCE(SUM(${noDoer}), 0) AS unknown
         FROM history h LEFT JOIN tasks t ON t.id = h.task_id
         WHERE h.kind = 'daily' AND ${range}
         GROUP BY h.task_id ORDER BY t.id IS NULL, t.sort, h.task_id`,
      )
      .bind(from, to),
    // やった人ごと。回数は一緒にやった家事をそれぞれ 1 回と数え、分担の数は人数で分ける。並びは分担の数の多い順
    // (ROUND は、小数のわずかなずれで同じ数の人の順が入れ替わらないようにするため)
    db
      .prepare(
        `SELECT COALESCE(m.name, d.name) AS name, COALESCE(m.color, 0) AS color, COUNT(*) AS count, ${SHARE} AS shareExact
         FROM history_doers d JOIN history h ON h.id = d.history_id LEFT JOIN members m ON m.id = d.member_id
         WHERE h.done_at IS NOT NULL AND ${range}
         GROUP BY ${DOER_KEY} ORDER BY ROUND(${SHARE}, 9) DESC, m.sort IS NULL, m.sort, d.member_id`,
      )
      .bind(from, to),
    db
      .prepare(
        `SELECT h.task_id AS taskId, COALESCE(m.name, d.name) AS name, COALESCE(m.color, 0) AS color, COUNT(*) AS count
         FROM history_doers d JOIN history h ON h.id = d.history_id LEFT JOIN members m ON m.id = d.member_id
         WHERE h.kind = 'daily' AND h.done_at IS NOT NULL AND ${range}
         GROUP BY h.task_id, ${DOER_KEY} ORDER BY count DESC, m.sort IS NULL, m.sort, d.member_id`,
      )
      .bind(from, to),
  ])
  type Row = { taskId: number; name: string; color: number; count: number }
  return {
    from: days ? from : ((summary.results[0] as { firstDate: string | null })?.firstDate ?? to),
    to: boardDate(Date.now() - 86400_000),
    summary: summary.results[0],
    days: perDay.results,
    chores: (chores.results as { id: number; deleted: number }[]).map((t) => ({
      ...t,
      deleted: !!t.deleted,
      doers: (choreDoers.results as Row[])
        .filter((d) => d.taskId === t.id)
        .map(({ name, color, count }) => ({ name, color, count })),
    })),
    people: (people.results as { name: string; color: number; count: number; shareExact: number }[]).map((p) => ({
      ...p,
      share: roundShare(p.shareExact),
    })),
  }
}

app.get('/api/stats', async (c) => {
  const range = c.req.query('range') ?? '30'
  if (!(range in STATS_RANGES)) return c.json({ error: 'range は 7・30・all のどれかです' }, 400)
  return c.json({ range, ...(await getStats(c.env.DB, STATS_RANGES[range])) })
})

// ---------- ありがとう通信 ----------

// 月(YYYY-MM)を n か月ずらす(マイナスなら前)
export function shiftMonth(ym: string, n: number): string {
  const [y, m] = ym.split('-').map(Number)
  const i = y * 12 + (m - 1) + n
  return `${String(Math.floor(i / 12)).padStart(4, '0')}-${String((i % 12) + 1).padStart(2, '0')}`
}

// 日付(YYYY-MM-DD)を n 日ずらす
function shiftDay(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)
}

// 号の期間。today は家事の日付、firstDate は記録のある最初の日。
// end は数える期間の終わり(この日は含めない)。今月の号は今日の分を入れず、昨日まで。
// unsettled は、過去の日を付け外しできる 7 日のうちに、この号の日がまだ入っているか
export function letterRange(month: string, today: string, firstDate: string | null) {
  const start = `${month}-01`
  const next = `${shiftMonth(month, 1)}-01`
  const current = month === today.slice(0, 7)
  const end = current ? today : next
  return {
    from: firstDate && firstDate > start ? firstDate : start,
    to: shiftDay(end, -1),
    end,
    current,
    unsettled: !current && shiftDay(today, -HISTORY_DAYS) < next,
  }
}

// 開く号の月。param を省いたら前の月(見られる範囲の外なら、範囲に寄せる)。
// 見られるのは firstMonth(記録が無ければ今月)〜今月。範囲の外・形がちがうときは null
export function pickMonth(param: string | undefined, today: string, firstMonth: string | null): string | null {
  const thisMonth = today.slice(0, 7)
  const oldest = firstMonth && firstMonth < thisMonth ? firstMonth : thisMonth
  if (param === undefined) {
    const prev = shiftMonth(thisMonth, -1)
    if (prev < oldest) return oldest
    return prev
  }
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(param)) return null
  return param >= oldest && param <= thisMonth ? param : null
}

// 曜日ごとの割合(画面に出す整数の %)から、いちばん高い・低い曜日を選ぶ。
// 7 曜日のどれかが 2 日より少なければ null
function letterWeek(rows: { wday: number; days: number; total: number; done: number }[]) {
  if (rows.length < 7 || rows.some((r) => r.days < 2)) return null
  const rates = rows.map((r) => ({ wday: r.wday, rate: Math.round((r.done / r.total) * 100) }))
  const max = Math.max(...rates.map((r) => r.rate))
  const min = Math.min(...rates.map((r) => r.rate))
  if (max === min) return { best: null, worst: null }
  const pick = (rate: number) => ({ days: rates.filter((r) => r.rate === rate).map((r) => r.wday), rate })
  return { best: pick(max), worst: min === 100 ? null : pick(min) }
}

// 号 1 つぶん。記録(history)から開くたびに数え、保存しない。見られない号なら null
async function getLetter(db: D1Database, param: string | undefined) {
  const today = boardDate()
  const first = await db
    .prepare(
      `SELECT (SELECT MIN(date) FROM history WHERE date < ?1) AS firstDate,
         (SELECT MIN(h.date) FROM history_thanks x JOIN history h ON h.id = x.history_id WHERE h.date < ?1) AS thanksFrom`,
    )
    .bind(today)
    .first<{ firstDate: string | null; thanksFrom: string | null }>()
  const firstDate = first?.firstDate ?? null
  const thanksFrom = first?.thanksFrom ?? null
  const firstMonth = firstDate?.slice(0, 7) ?? null
  const month = pickMonth(param, today, firstMonth)
  if (!month) return null
  const { from, to, end, current, unsettled } = letterRange(month, today, firstDate)

  const range = 'h.date >= ?1 AND h.date < ?2'
  const who = 'd.member_id AS memberId, CASE WHEN d.member_id = 0 THEN d.name END AS zeroName'
  const bind = [`${month}-01`, end]
  const [summary, week, people, chores, rarest, thanks] = await db.batch([
    // みんなで: 毎日の家事・今日だけ・やった人なしの完了をまとめて数える。一緒にやった家事も 1 件
    db
      .prepare(
        `SELECT COUNT(DISTINCT h.date) AS days, COUNT(h.done_at) AS done,
           COALESCE(SUM(h.done_at IS NOT NULL AND (SELECT COUNT(*) FROM history_doers n WHERE n.history_id = h.id) >= 2), 0) AS together
         FROM history h WHERE ${range}`,
      )
      .bind(...bind),
    // 曜日ごと。分母は記録された家事の数(未完了も入る)。日ごとの割合は平均しない
    db
      .prepare(
        `SELECT CAST(strftime('%w', h.date) AS INTEGER) AS wday, COUNT(DISTINCT h.date) AS days,
           COUNT(*) AS total, COUNT(h.done_at) AS done
         FROM history h WHERE ${range} GROUP BY wday`,
      )
      .bind(...bind),
    // やった人ごと。一緒にやってもそれぞれ 1 回。並びは家族の並び順(回数の順にしない)、消した家族はそのあと
    db
      .prepare(
        `SELECT ${who}, COALESCE(m.name, d.name) AS name, COALESCE(m.color, 0) AS color, COUNT(*) AS count
         FROM history_doers d JOIN history h ON h.id = d.history_id LEFT JOIN members m ON m.id = d.member_id
         WHERE h.done_at IS NOT NULL AND ${range}
         GROUP BY ${DOER_KEY} ORDER BY m.sort IS NULL, m.sort, d.member_id`,
      )
      .bind(...bind),
    // 人ごとの、よくやった家事。毎日の家事は家事ごと(今の名前、消されていれば最後に記録した名前)、
    // 今日だけのタスクは同じ名前をまとめる。同じ回数ならボードの並び順(今の毎日の家事 → 消した毎日の家事 → 今日だけは先に足した順)
    db
      .prepare(
        `SELECT ${who},
           CASE WHEN h.kind = 'daily'
             THEN COALESCE(t.title, (SELECT y.title FROM history y WHERE y.task_id = h.task_id ORDER BY y.date DESC LIMIT 1))
             ELSE h.title END AS title,
           COUNT(*) AS count
         FROM history_doers d JOIN history h ON h.id = d.history_id
           LEFT JOIN tasks t ON t.id = h.task_id AND h.kind = 'daily'
         WHERE h.done_at IS NOT NULL AND ${range}
         GROUP BY ${DOER_KEY}, h.kind, CASE WHEN h.kind = 'daily' THEN h.task_id ELSE h.title END
         ORDER BY count DESC, h.kind = 'once', t.id IS NULL, t.sort, MIN(h.id)`,
      )
      .bind(...bind),
    // 実施日の割合がいちばん低い、今ある毎日の家事。同じ割合ならボードの並び順
    db
      .prepare(
        `SELECT t.title, COUNT(*) AS total, COUNT(h.done_at) AS done
         FROM history h JOIN tasks t ON t.id = h.task_id
         WHERE h.kind = 'daily' AND ${range}
         GROUP BY h.task_id ORDER BY COUNT(h.done_at) * 1.0 / COUNT(*), t.sort, t.id LIMIT 1`,
      )
      .bind(...bind),
    // ありがとうが押された回数。送った家事の日付の月に数える
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM history_thanks x JOIN history h ON h.id = x.history_id
         WHERE h.done_at IS NOT NULL AND ${range}`,
      )
      .bind(...bind),
  ])

  type Who = { memberId: number; zeroName: string | null }
  const keyOf = (r: Who) => `${r.memberId}:${r.zeroName ?? ''}`
  const s = summary.results[0] as { days: number; done: number; together: number }
  const choreRows = chores.results as (Who & { title: string })[]
  const rare = rarest.results[0] as { title: string; total: number; done: number } | undefined
  return {
    month,
    today,
    firstMonth,
    current,
    from,
    to,
    unsettled,
    days: s.days,
    done: s.done,
    together: s.together,
    people: (people.results as (Who & { name: string; color: number; count: number })[]).map((p) => ({
      name: p.name,
      color: p.color,
      count: p.count,
      // 家事の名前だけを 3 つまで(回数は返さない)
      chores: choreRows
        .filter((r) => keyOf(r) === keyOf(p))
        .slice(0, 3)
        .map((r) => r.title),
    })),
    week: letterWeek(week.results as { wday: number; days: number; total: number; done: number }[]),
    rarest: rare && rare.done < rare.total ? rare : null,
    // ありがとうの記録が無い時期(はじめて送った家事の月より前)の号は null
    thanks:
      thanksFrom && month >= thanksFrom.slice(0, 7) ? ((thanks.results[0] as { n: number } | undefined)?.n ?? 0) : null,
  }
}

app.get('/api/letter', async (c) => {
  const letter = await getLetter(c.env.DB, c.req.query('month'))
  if (!letter) return c.json({ error: 'この号は見られません' }, 400)
  return c.json(letter)
})

// ---------- ごほうび(ポイントを使う) ----------

// 一覧に出す、使った記録の数
const USES_MAX = 100

async function getRewards(db: D1Database) {
  const uses = await db
    .prepare(
      `SELECT u.id, COALESCE(m.name, u.name) AS name, COALESCE(m.color, 0) AS color, u.points, u.yen_per_point AS yenPerPoint,
         u.used_date AS date, u.canceled_at IS NOT NULL AS canceled
       FROM point_uses u LEFT JOIN members m ON m.id = u.member_id ORDER BY u.id DESC LIMIT ${USES_MAX}`,
    )
    .all<{ canceled: number }>()
  return { ...(await getPoints(db)), uses: uses.results.map((u) => ({ ...u, canceled: !!u.canceled })) }
}

app.get('/api/rewards', async (c) => c.json(await getRewards(c.env.DB)))

// ポイントを使う。使えるポイントより多くは使えない
app.post('/api/rewards/uses', async (c) => {
  const body = await c.req
    .json<{ memberId?: unknown; points?: unknown }>()
    .catch(() => ({}) as { memberId?: unknown; points?: unknown })
  const db = c.env.DB
  const points = Number(body.points)
  if (!Number.isInteger(points) || points < 1)
    return c.json({ error: 'ポイントは 1 以上の整数で入力してください' }, 400)
  const { points: people, yenPerPoint } = await getPoints(db)
  const who = people.find((p) => p.id === Number(body.memberId))
  if (!who) return c.json({ error: '家族が見つかりません' }, 400)
  if (points > who.balance) return c.json({ error: `使えるのは ${Math.max(who.balance, 0)} ポイントまでです` }, 400)
  await db
    .prepare(
      'INSERT INTO point_uses (member_id, name, points, yen_per_point, used_date, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
    )
    .bind(who.id, who.name, points, yenPerPoint, boardDate(), Date.now())
    .run()
  return c.json(await getRewards(db))
})

// 使った記録を取り消す(行は消さず、取り消しの印を付ける)
app.post('/api/rewards/uses/:id/cancel', async (c) => {
  const db = c.env.DB
  await db
    .prepare('UPDATE point_uses SET canceled_at = ?2 WHERE id = ?1 AND canceled_at IS NULL')
    .bind(Number(c.req.param('id')), Date.now())
    .run()
  return c.json(await getRewards(db))
})

// 設定。今は 1 ポイントが何円かだけ
app.patch('/api/settings', async (c) => {
  const body = await c.req.json<{ yenPerPoint?: unknown }>().catch(() => ({}) as { yenPerPoint?: unknown })
  const yen = Number(body.yenPerPoint)
  if (!Number.isInteger(yen) || yen < 1 || yen > YEN_MAX)
    return c.json({ error: `1 ポイントは 1〜${YEN_MAX} 円で入力してください` }, 400)
  await c.env.DB.prepare(
    "INSERT INTO meta (key, value) VALUES ('yen_per_point', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  )
    .bind(String(yen))
    .run()
  return c.json(await getBoard(c.env.DB))
})

app.post('/api/members', async (c) => {
  const body = await c.req.json<{ name?: string }>().catch(() => ({}) as { name?: string })
  const name = cleanText(body.name, NAME_MAX)
  if (!name) return c.json({ error: `1〜${NAME_MAX}文字で入力してください` }, 400)
  // 色は、いちばん使われていない色(同じなら若い番号)
  const used = await c.env.DB.prepare('SELECT color, COUNT(*) AS n FROM members GROUP BY color').all<{
    color: number
    n: number
  }>()
  const count = (k: number) => used.results.find((r) => r.color === k)?.n ?? 0
  let color = 1
  for (let k = 2; k <= COLOR_COUNT; k++) if (count(k) < count(color)) color = k
  const row = await c.env.DB.prepare(
    'INSERT INTO members (name, sort, color) VALUES (?1, (SELECT COALESCE(MAX(sort), 0) + 1 FROM members), ?2) RETURNING id',
  )
    .bind(name, color)
    .first<{ id: number }>()
  return c.json({ ...(await getBoard(c.env.DB)), createdId: row?.id })
})

// 名前と色のどちらか(または両方)を変える
app.patch('/api/members/:id', async (c) => {
  const body = await c.req
    .json<{ name?: string; color?: unknown }>()
    .catch(() => ({}) as { name?: string; color?: unknown })
  const id = Number(c.req.param('id'))
  const updates: D1PreparedStatement[] = []
  if (body.name !== undefined) {
    const name = cleanText(body.name, NAME_MAX)
    if (!name) return c.json({ error: `1〜${NAME_MAX}文字で入力してください` }, 400)
    updates.push(c.env.DB.prepare('UPDATE members SET name = ?1 WHERE id = ?2').bind(name, id))
  }
  if (body.color !== undefined) {
    const color = Number(body.color)
    if (!Number.isInteger(color) || color < 1 || color > COLOR_COUNT)
      return c.json({ error: `色は 1〜${COLOR_COUNT} です` }, 400)
    updates.push(c.env.DB.prepare('UPDATE members SET color = ?1 WHERE id = ?2').bind(color, id))
  }
  if (!updates.length) return c.json({ error: '名前か色を指定してください' }, 400)
  await c.env.DB.batch(updates)
  return c.json(await getBoard(c.env.DB))
})

app.delete('/api/members/:id', async (c) => {
  // やった人からは task_doers の ON DELETE CASCADE で外れる。家事の担当は tasks.owner_id の ON DELETE SET NULL で外れる
  await c.env.DB.prepare('DELETE FROM members WHERE id = ?1')
    .bind(Number(c.req.param('id')))
    .run()
  return c.json(await getBoard(c.env.DB))
})

app.all('/api/*', (c) => c.json({ error: 'not found' }, 404))

// 予想しないエラー。理由はログにだけ残し、画面にはそのまま見せられる文を返す
app.onError((e, c) => {
  logError('api_error', e, { method: c.req.method, path: c.req.path })
  return c.json({ error: 'サーバーでエラーが起きました。少し待ってから、もう一度ためしてください' }, 500)
})

export default {
  fetch: app.fetch,
  // 毎朝 4:00 JST(= 19:00 UTC)の Cron。日付が変わっていればリセットする
  async scheduled(_controller: ScheduledController, env: Bindings, ctx: ExecutionContext) {
    ctx.waitUntil(ensureToday(env.DB, 'cron'))
  },
} satisfies ExportedHandler<Bindings>
