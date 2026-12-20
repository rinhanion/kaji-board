import { env } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { boardDate, letterRange, pickMonth, shiftMonth } from '../src/index'
import { api, request, runCron, seed } from './helpers'

// ありがとう通信(GET /api/letter)と、ボードのお知らせの月(GET /api/board の letterMonth)。
// 月の区切りや 7 日の決まりを仕様の例の日付で確かめるため、時計(Date)だけを止めて動かす

type WeekPick = { days: number[]; rate: number }
type Letter = {
  month: string
  today: string
  firstMonth: string | null
  current: boolean
  from: string
  to: string
  unsettled: boolean
  days: number
  done: number
  together: number
  people: { name: string; color: number; count: number; chores: string[] }[]
  week: { best: WeekPick | null; worst: WeekPick | null } | null
  rarest: { title: string; total: number; done: number } | null
  thanks: number | null
  error?: string
}

// JST の時刻で、時計を合わせる(例: at('2026-12-20 12:00'))
function at(jst: string) {
  vi.setSystemTime(new Date(`${jst.replace(' ', 'T')}:00+09:00`))
}

let nextId = 1

type Doer = [number, string]
// 記録を 1 件足す。doers は [member_id, 名前]、thanks は送った人の [member_id, 名前]
async function addHistory(
  date: string,
  taskId: number,
  title: string,
  done: boolean,
  doers: Doer[] = [],
  { kind = 'daily', thanks = [] as Doer[] } = {},
) {
  const id = nextId++
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO history (id, date, task_id, title, kind, created_at, done_at) VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6)',
    ).bind(id, date, taskId, title, kind, done ? 1 : null),
    ...doers.map(([m, name]) =>
      env.DB.prepare('INSERT INTO history_doers (history_id, member_id, name) VALUES (?1, ?2, ?3)').bind(id, m, name),
    ),
    ...thanks.map(([m, name]) =>
      env.DB.prepare('INSERT INTO history_thanks (history_id, member_id, name) VALUES (?1, ?2, ?3)').bind(id, m, name),
    ),
  ])
  return id
}

// 今日だけのタスクは、毎回ちがう task_id で記録される
let onceId = 1000
const addOnce = (date: string, title: string, done: boolean, doers: Doer[] = [], thanks: Doer[] = []) =>
  addHistory(date, onceId++, title, done, doers, { kind: 'once', thanks })

const addMember = (id: number, name: string, sort = id, color = id) =>
  env.DB.prepare('INSERT INTO members (id, name, sort, color) VALUES (?1, ?2, ?3, ?4)')
    .bind(id, name, sort, color)
    .run()
const addTask = (id: number, title: string, sort = id) =>
  env.DB.prepare("INSERT INTO tasks (id, title, kind, sort, created_at) VALUES (?1, ?2, 'daily', ?3, 0)")
    .bind(id, title, sort)
    .run()

// その月の日付をぜんぶ(YYYY-MM-DD)
function daysOf(month: string): string[] {
  const [y, m] = month.split('-').map(Number)
  const n = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return Array.from({ length: n }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`)
}
const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay()

const letter = (month?: string) => api<Letter>('GET', `/api/letter${month === undefined ? '' : `?month=${month}`}`)
const board = () => api<{ date: string; letterMonth: string | null }>('GET', '/api/board')

const MAMA: Doer = [1, 'ママ']
const PAPA: Doer = [2, 'パパ']

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  at('2026-12-20 12:00')
  nextId = 1
  onceId = 1000
  await seed()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('月と期間を決める関数', () => {
  it('shiftMonth は年をまたいで月をずらす', () => {
    expect(shiftMonth('2026-12', 1)).toBe('2027-01')
    expect(shiftMonth('2027-01', -1)).toBe('2026-12')
    expect(shiftMonth('2026-11', -13)).toBe('2025-10')
    expect(shiftMonth('2026-11', 0)).toBe('2026-11')
  })

  it('12月20日に開くと 11月号が選ばれ、期間は 11月1日〜11月30日', () => {
    expect(pickMonth(undefined, '2026-12-20', '2026-08')).toBe('2026-11')
    expect(letterRange('2026-11', '2026-12-20', '2026-08-15')).toEqual({
      from: '2026-11-01',
      to: '2026-11-30',
      end: '2026-12-01',
      current: false,
      unsettled: false,
    })
  })

  it('1月に開くと、年をまたいで前の年の 12月号が選ばれる', () => {
    expect(pickMonth(undefined, '2027-01-01', '2026-08')).toBe('2026-12')
    expect(letterRange('2026-12', '2027-01-10', '2026-08-15')).toMatchObject({ from: '2026-12-01', to: '2026-12-31' })
  })

  it('12月1日 3:30 の家事の日付は 11月30日なので、その時刻に選ばれる号は 10月号。4:00 からは 11月号', () => {
    const before = boardDate(Date.parse('2026-12-01T03:30:00+09:00'))
    const after = boardDate(Date.parse('2026-12-01T04:00:00+09:00'))
    expect(before).toBe('2026-11-30')
    expect(after).toBe('2026-12-01')
    expect(pickMonth(undefined, before, '2026-08')).toBe('2026-10')
    expect(pickMonth(undefined, after, '2026-08')).toBe('2026-11')
  })

  it('見られるのは記録のある最初の月から今月まで。範囲の外は null', () => {
    expect(pickMonth('2026-08', '2026-12-20', '2026-08')).toBe('2026-08')
    expect(pickMonth('2026-07', '2026-12-20', '2026-08')).toBeNull()
    expect(pickMonth('2026-12', '2026-12-20', '2026-08')).toBe('2026-12')
    expect(pickMonth('2027-01', '2026-12-20', '2026-08')).toBeNull()
  })

  it('形がちがう月は null', () => {
    for (const bad of ['2026-13', '2026-00', '2026-1', '26-11', '2026-11-01', '2026/11', 'abc', '', ' 2026-11']) {
      expect(pickMonth(bad, '2026-12-20', '2026-08'), bad).toBeNull()
    }
  })

  it('記録が今月から始まった・まだ無いときは、省くと今月の号になり、前の月は見られない', () => {
    expect(pickMonth(undefined, '2026-12-20', '2026-12')).toBe('2026-12')
    expect(pickMonth(undefined, '2026-12-20', null)).toBe('2026-12')
    expect(pickMonth('2026-11', '2026-12-20', null)).toBeNull()
  })

  it('今月の号は(途中)で、期間は 1日〜昨日', () => {
    expect(letterRange('2026-12', '2026-12-20', '2026-08-15')).toEqual({
      from: '2026-12-01',
      to: '2026-12-19',
      end: '2026-12-20',
      current: true,
      unsettled: false,
    })
  })

  it('記録を取りはじめた月の号は、記録のある最初の日から始まる', () => {
    expect(letterRange('2026-08', '2026-12-20', '2026-08-15')).toMatchObject({ from: '2026-08-15', to: '2026-08-31' })
  })

  it('前の月の号は 12月7日まで「数が変わることがある」で、12月8日からはそうでない', () => {
    for (const [today, unsettled] of [
      ['2026-12-01', true],
      ['2026-12-05', true],
      ['2026-12-07', true],
      ['2026-12-08', false],
      ['2026-12-31', false],
    ] as const) {
      expect(letterRange('2026-11', today, '2026-08-15').unsettled, today).toBe(unsettled)
    }
    // 年をまたいでも同じ
    expect(letterRange('2026-12', '2027-01-07', null).unsettled).toBe(true)
    expect(letterRange('2026-12', '2027-01-08', null).unsettled).toBe(false)
    // 2 か月前の号と、今月の号は、変わることがあると出さない
    expect(letterRange('2026-10', '2026-12-05', '2026-08-15').unsettled).toBe(false)
    expect(letterRange('2026-12', '2026-12-05', '2026-08-15').unsettled).toBe(false)
  })
})

describe('号の範囲と月の区切り(API)', () => {
  it('12月20日に month なしで開くと、11月号が出る', async () => {
    await addHistory('2026-08-15', 1, '洗濯', true, [MAMA])
    await addHistory('2026-11-10', 1, '洗濯', true, [MAMA])
    const { status, data } = await letter()
    expect(status).toBe(200)
    expect(data).toMatchObject({
      month: '2026-11',
      today: '2026-12-20',
      firstMonth: '2026-08',
      current: false,
      from: '2026-11-01',
      to: '2026-11-30',
      unsettled: false,
      days: 1,
      done: 1,
    })
  })

  it('12月1日 3:30 に完了した家事は、リセットで 11月30日の記録になり、11月号に入って 12月号には入らない', async () => {
    at('2026-11-30 12:00')
    await seed()
    await addHistory('2026-11-29', 2, '食器洗い', true, [PAPA])
    at('2026-12-01 03:30')
    expect((await api('POST', '/api/tasks/1/check', { memberIds: [1] })).status).toBe(200)
    at('2026-12-01 04:00')
    await runCron()

    at('2026-12-20 12:00')
    const nov = await letter('2026-11')
    expect(nov.data).toMatchObject({ days: 2, done: 2 })
    expect(nov.data.people.find((p) => p.name === 'ママ')?.count).toBe(1)
    const dec = await letter('2026-12')
    expect(dec.data.done).toBe(0)
  })

  it('‹ で戻れるのは記録のある最初の月まで。それより前と今月より後は 400', async () => {
    await addHistory('2026-08-15', 1, '洗濯', true, [MAMA])
    expect((await letter('2026-08')).status).toBe(200)
    expect((await letter('2026-10')).data.month).toBe('2026-10')
    for (const m of ['2026-07', '2025-12', '2027-01']) {
      const { status, data } = await letter(m)
      expect(status, m).toBe(400)
      expect(data.error).toBe('この号は見られません')
    }
  })

  it('形がちがう month は 400', async () => {
    await addHistory('2026-08-15', 1, '洗濯', true, [MAMA])
    for (const m of ['2026-13', '2026-00', '2026-1', '2026-11-01', 'abc', '', '%27--']) {
      const { status, data } = await letter(m)
      expect(status, m).toBe(400)
      expect(data.error).toBe('この号は見られません')
    }
  })

  it('今月の号は(途中)で期間は昨日まで。今日の記録と、今日ボードで完了した家事は入らない', async () => {
    await addHistory('2026-11-10', 1, '洗濯', true, [MAMA]) // 記録は前の月から
    await addHistory('2026-12-19', 1, '洗濯', true, [MAMA])
    // その日のうちに消した完了の家事の写しのように、今日の日付の記録が先に入っていることがある
    await addHistory('2026-12-20', 9, '消した家事', true, [MAMA])
    await api('POST', '/api/tasks/2/check', { memberIds: [2] })
    const { data } = await letter('2026-12')
    expect(data).toMatchObject({
      month: '2026-12',
      current: true,
      from: '2026-12-01',
      to: '2026-12-19',
      days: 1,
      done: 1,
    })
    expect(data.people.map((p) => [p.name, p.count])).toEqual([['ママ', 1]])
  })

  it('今日の日付の記録しか無いときは、その月はまだ記録のある月にならない', async () => {
    await addHistory('2026-12-20', 9, '消した家事', true, [MAMA])
    const { data } = await letter()
    expect(data).toMatchObject({ month: '2026-12', firstMonth: null, days: 0 })
  })

  it('記録を取りはじめた月の号は、期間が記録のある最初の日から始まる', async () => {
    await addHistory('2026-08-15', 1, '洗濯', true, [MAMA])
    await addHistory('2026-08-20', 1, '洗濯', true, [MAMA])
    const { data } = await letter('2026-08')
    expect(data).toMatchObject({ from: '2026-08-15', to: '2026-08-31', days: 2, done: 2 })
  })

  it('最初の月と今月のあいだの、記録が 1 件も無い月も見られ、days が 0', async () => {
    await addHistory('2026-08-15', 1, '洗濯', true, [MAMA])
    await addHistory('2026-11-10', 1, '洗濯', true, [MAMA])
    const { status, data } = await letter('2026-09')
    expect(status).toBe(200)
    expect(data).toMatchObject({
      month: '2026-09',
      days: 0,
      done: 0,
      together: 0,
      people: [],
      week: null,
      rarest: null,
    })
  })

  it('記録が 1 件も無いときは、今月の号だけが見られる', async () => {
    const { status, data } = await letter()
    expect(status).toBe(200)
    expect(data).toMatchObject({ month: '2026-12', firstMonth: null, current: true, days: 0, done: 0, thanks: null })
    expect((await letter('2026-11')).status).toBe(400)
  })

  it('12月5日に 11月号を開くと「数が変わることがある」が付き、12月8日には付かない', async () => {
    await addHistory('2026-11-10', 1, '洗濯', true, [MAMA])
    for (const [day, unsettled] of [
      ['2026-12-05 12:00', true],
      ['2026-12-07 12:00', true],
      ['2026-12-08 03:59', true], // 家事の日付はまだ 12月7日
      ['2026-12-08 04:00', false],
    ] as const) {
      at(day)
      const { data } = await letter('2026-11')
      expect(data.unsettled, day).toBe(unsettled)
    }
  })

  it('1月10日に month なしで開くと、年をまたいで 12月号が出る', async () => {
    await addHistory('2026-11-10', 1, '洗濯', true, [MAMA])
    await addHistory('2026-12-05', 1, '洗濯', true, [MAMA])
    at('2027-01-10 12:00')
    const { data } = await letter()
    expect(data).toMatchObject({ month: '2026-12', today: '2027-01-10', firstMonth: '2026-11', current: false })
    expect((await letter('2027-01')).data.current).toBe(true)
  })

  it('12月3日に 11月30日の家事をあとから完了にすると、11月号の件数が 1 増える(号を保存していない)', async () => {
    at('2026-12-03 12:00')
    await seed()
    await addHistory('2026-11-29', 2, '食器洗い', true, [PAPA])
    const id = await addHistory('2026-11-30', 1, '洗濯', false)
    const before = (await letter('2026-11')).data
    expect(before).toMatchObject({ done: 1, unsettled: true })
    expect(before.people.map((p) => p.name)).toEqual(['パパ'])

    expect((await api('POST', `/api/history/${id}/check`, { memberIds: [1] })).status).toBe(200)
    const after = (await letter('2026-11')).data
    expect(after.done).toBe(2)
    expect(after.people.map((p) => [p.name, p.count])).toEqual([
      ['ママ', 1],
      ['パパ', 1],
    ])
    // 12月に送ったありがとうも、家事の日付の 11月号に入る
    expect((await api('POST', `/api/history/${id}/thanks`, { memberId: 2 })).status).toBe(200)
    expect((await letter('2026-11')).data.thanks).toBe(1)
    expect((await letter('2026-12')).data.thanks).toBe(0)
  })

  it('合言葉が無いと 401', async () => {
    const res = await request('GET', '/api/letter')
    expect(res.status).toBe(401)
  })
})

describe('みんなで', () => {
  it('毎日の家事・今日だけのタスク・やった人なしの完了を合わせて数え、未完了は入れない', async () => {
    await addHistory('2026-11-02', 1, '洗濯', true, [MAMA])
    await addHistory('2026-11-02', 2, '食器洗い', false)
    await addOnce('2026-11-02', '布団干し', true, [PAPA])
    await addHistory('2026-11-03', 1, '洗濯', true) // だれか
    await addHistory('2026-11-03', 2, '食器洗い', false)
    const { data } = await letter('2026-11')
    expect(data).toMatchObject({ days: 2, done: 3, together: 0 })
  })

  it('ママとパパが一緒にやった家事は、みんなでも 1 件、一緒にも 1 件', async () => {
    await addHistory('2026-11-02', 2, '食器洗い', true, [MAMA, PAPA])
    await addHistory('2026-11-02', 1, '洗濯', true, [MAMA])
    const { data } = await letter('2026-11')
    expect(data).toMatchObject({ done: 2, together: 1 })
  })

  it('一緒にやった記録が 1 件も無い月(1 人しか付けられなかった時期も)は together が 0', async () => {
    // 0003_doers.sql より前の記録は、写すときに member_id が入る(消した家族なら 0)
    await addHistory('2026-11-02', 1, '洗濯', true, [MAMA])
    await addHistory('2026-11-03', 1, '洗濯', true, [[0, 'じいじ']])
    const { data } = await letter('2026-11')
    expect(data.together).toBe(0)
    // カードは出る
    expect(data.people.map((p) => [p.name, p.count])).toEqual([
      ['ママ', 1],
      ['じいじ', 1],
    ])
  })

  it('完了した家事が 0 件の月は done が 0 で、カードも曜日も挑戦の家事も無い', async () => {
    await addHistory('2026-11-02', 1, '洗濯', false)
    const { data } = await letter('2026-11')
    expect(data).toMatchObject({ days: 1, done: 0, together: 0, people: [], week: null })
  })
})

describe('一人ずつのありがとう', () => {
  it('カードは家族の並び順。回数の多いパパが後ろの家族なら、ママが先', async () => {
    for (const d of ['2026-11-02', '2026-11-03', '2026-11-04']) await addHistory(d, 1, '洗濯', true, [PAPA])
    await addHistory('2026-11-02', 2, '食器洗い', true, [MAMA])
    const { data } = await letter('2026-11')
    expect(data.people.map((p) => [p.name, p.color, p.count])).toEqual([
      ['ママ', 1, 1],
      ['パパ', 2, 3],
    ])
    // 並び順を変えると、カードの並びも変わる
    await env.DB.prepare('UPDATE members SET sort = 0 WHERE id = 2').run()
    expect((await letter('2026-11')).data.people.map((p) => p.name)).toEqual(['パパ', 'ママ'])
  })

  it('一緒にやった家事は、それぞれのカードに 1 回ずつ入る', async () => {
    await addHistory('2026-11-02', 2, '食器洗い', true, [MAMA, PAPA])
    const { data } = await letter('2026-11')
    expect(data.people.map((p) => [p.name, p.count])).toEqual([
      ['ママ', 1],
      ['パパ', 1],
    ])
  })

  it('その月にやっていない家族のカードは出ず、0 回のカードはどこにも無い', async () => {
    await addMember(3, 'たろう')
    await addHistory('2026-11-02', 1, '洗濯', true, [MAMA])
    await addHistory('2026-10-02', 1, '洗濯', true, [[3, 'たろう']])
    const { data } = await letter('2026-11')
    expect(data.people.map((p) => p.name)).toEqual(['ママ'])
    expect(data.people.every((p) => p.count > 0)).toBe(true)
  })

  it('消した家族も、その月にやっていれば写した名前と灰色(color 0)で、今の家族のあとに出る', async () => {
    await addHistory('2026-11-02', 1, '洗濯', true, [PAPA])
    await addHistory('2026-11-02', 2, '食器洗い', true, [MAMA])
    await env.DB.prepare('DELETE FROM members WHERE id = 1').run()
    const { data } = await letter('2026-11')
    expect(data.people.map((p) => [p.name, p.color, p.count])).toEqual([
      ['パパ', 2, 1],
      ['ママ', 0, 1],
    ])
  })

  it('名前と色は、前の号でも今の家族の名前と色で出す', async () => {
    await addHistory('2026-11-02', 1, '洗濯', true, [MAMA])
    await env.DB.prepare("UPDATE members SET name = 'おかあさん', color = 5 WHERE id = 1").run()
    const { data } = await letter('2026-11')
    expect(data.people.map((p) => [p.name, p.color])).toEqual([['おかあさん', 5]])
  })

  it('やった人なしで完了した家事は、どのカードの回数にも入らない', async () => {
    await addHistory('2026-11-02', 1, '洗濯', true, [MAMA])
    await addHistory('2026-11-02', 2, '食器洗い', true)
    const { data } = await letter('2026-11')
    expect(data.done).toBe(2)
    expect(data.people.map((p) => [p.name, p.count])).toEqual([['ママ', 1]])
  })

  it('家族が 1 人の月は、カードが 1 枚で、together が 0', async () => {
    await addHistory('2026-11-02', 1, '洗濯', true, [MAMA])
    await addHistory('2026-11-03', 2, '食器洗い', true, [MAMA])
    const { data } = await letter('2026-11')
    expect(data.people).toHaveLength(1)
    expect(data.together).toBe(0)
  })

  it('カードには、ありがとうの数を返さない(名前・色・回数・よくやった家事だけ)', async () => {
    await addHistory('2026-11-02', 1, '洗濯', true, [MAMA], { thanks: [PAPA] })
    const { data } = await letter('2026-11')
    expect(data.people).toHaveLength(1)
    expect(Object.keys(data.people[0]).sort()).toEqual(['chores', 'color', 'count', 'name'])
  })
})

describe('よくやった家事', () => {
  beforeEach(async () => {
    await addTask(3, '猫のごはん', 0) // ボードではいちばん上
    await addTask(4, '掃除機')
  })

  it('回数の多い順に 3 つまで。同じ回数ならボードの並び順で、家事の名前だけを返す', async () => {
    // ママ: 食器洗い 3、洗濯 2、猫のごはん 2、掃除機 1
    const nov = daysOf('2026-11')
    for (const d of nov.slice(0, 3)) await addHistory(d, 2, '食器洗い', true, [MAMA])
    for (const d of nov.slice(0, 2)) await addHistory(d, 1, '洗濯', true, [MAMA])
    for (const d of nov.slice(0, 2)) await addHistory(d, 3, '猫のごはん', true, [MAMA])
    await addHistory(nov[0], 4, '掃除機', true, [MAMA])
    const { data } = await letter('2026-11')
    expect(data.people[0].chores).toEqual(['食器洗い', '猫のごはん', '洗濯'])
  })

  it('家事が 3 つより少ない人は、あるだけ出す', async () => {
    await addHistory('2026-11-02', 1, '洗濯', true, [PAPA])
    const { data } = await letter('2026-11')
    expect(data.people[0]).toMatchObject({ name: 'パパ', chores: ['洗濯'] })
  })

  it('一人ずつ別に数える(パパの家事がママのカードに入らない)', async () => {
    await addHistory('2026-11-02', 1, '洗濯', true, [MAMA])
    await addHistory('2026-11-02', 2, '食器洗い', true, [PAPA])
    await addHistory('2026-11-03', 3, '猫のごはん', true, [MAMA, PAPA])
    const { data } = await letter('2026-11')
    expect(data.people.map((p) => [p.name, p.chores])).toEqual([
      ['ママ', ['猫のごはん', '洗濯']],
      ['パパ', ['猫のごはん', '食器洗い']],
    ])
  })

  it('毎日の家事の名前を月の途中で変えても 1 つの家事として数え、今の名前で出す', async () => {
    await addHistory('2026-11-02', 1, '洗濯', true, [MAMA])
    await addHistory('2026-11-03', 1, '洗濯', true, [MAMA])
    await addHistory('2026-11-10', 1, '洗濯物', true, [MAMA])
    for (const d of ['2026-11-02', '2026-11-03']) await addHistory(d, 2, '食器洗い', true, [MAMA])
    await env.DB.prepare("UPDATE tasks SET title = '洗たく' WHERE id = 1").run()
    const { data } = await letter('2026-11')
    expect(data.people[0].chores).toEqual(['洗たく', '食器洗い'])
  })

  it('消した毎日の家事は、最後に記録された名前で、今ある家事のあとに出る', async () => {
    await addHistory('2026-11-02', 9, '窓ふき', true, [MAMA])
    await addHistory('2026-11-09', 9, '窓みがき', true, [MAMA])
    await addHistory('2026-11-02', 4, '掃除機', true, [MAMA])
    await addHistory('2026-11-03', 4, '掃除機', true, [MAMA])
    const { data } = await letter('2026-11')
    expect(data.people[0].chores).toEqual(['掃除機', '窓みがき'])
  })

  it('今日だけのタスク「布団干し」を別々の日に 4 回やると、1 つの家事にまとまって上位に出る', async () => {
    for (const d of ['2026-11-02', '2026-11-05', '2026-11-08', '2026-11-11']) await addOnce(d, '布団干し', true, [MAMA])
    for (const d of ['2026-11-02', '2026-11-03', '2026-11-04']) await addHistory(d, 1, '洗濯', true, [MAMA])
    for (const d of ['2026-11-02', '2026-11-03']) await addHistory(d, 2, '食器洗い', true, [MAMA])
    await addHistory('2026-11-02', 3, '猫のごはん', true, [MAMA])
    const { data } = await letter('2026-11')
    expect(data.people[0].chores).toEqual(['布団干し', '洗濯', '食器洗い'])
    expect(data.people[0].count).toBe(10)
  })

  it('同じ回数なら、毎日の家事が先で、今日だけのタスクは先に足した順', async () => {
    await addOnce('2026-11-02', '布団干し', true, [MAMA])
    await addOnce('2026-11-03', '網戸', true, [MAMA])
    await addHistory('2026-11-04', 4, '掃除機', true, [MAMA])
    const { data } = await letter('2026-11')
    expect(data.people[0].chores).toEqual(['掃除機', '布団干し', '網戸'])
  })

  it('完了していない家事は、よくやった家事に入らない', async () => {
    await addHistory('2026-11-02', 1, '洗濯', true, [MAMA])
    await addHistory('2026-11-03', 2, '食器洗い', false)
    const { data } = await letter('2026-11')
    expect(data.people[0].chores).toEqual(['洗濯'])
  })
})

// その月の毎日に、rows(date, 曜日) の記録を入れる
async function fillMonth(
  month: string,
  rows: (date: string, wday: number) => { task: number; title: string; done: boolean; once?: boolean }[],
  dates = daysOf(month),
) {
  for (const date of dates) {
    for (const r of rows(date, weekday(date))) {
      if (r.once) await addOnce(date, r.title, r.done, r.done ? [MAMA] : [])
      else await addHistory(date, r.task, r.title, r.done, r.done ? [MAMA] : [])
    }
  }
}

describe('うまくいっていること・挑戦したいこと: 曜日', () => {
  it('いちばん終わった曜日と、いちばん残った曜日を出す。今日だけのタスクと未完了も分母に入る', async () => {
    // 2026年10月: 土は 2/2、火は 洗濯だけ(50%)、日は 今日だけのタスクが残る(2/3)、ほかは最初の週だけ食器洗いが残る
    await fillMonth('2026-10', (date, w) => {
      const day = Number(date.slice(8))
      const rows = [
        { task: 1, title: '洗濯', done: true },
        { task: 2, title: '食器洗い', done: w === 6 || w === 0 || (w !== 2 && day > 7) },
      ]
      if (w === 0) return [...rows, { task: 0, title: '布団干し', done: false, once: true }]
      return rows
    })
    const { data } = await letter('2026-10')
    expect(data.week).toEqual({ best: { days: [6], rate: 100 }, worst: { days: [2], rate: 50 } })
  })

  it('割合は、その曜日の完了の合計 ÷ 家事の数の合計(日ごとの割合を平均しない)', async () => {
    // 火曜日: 10月6日は 4 件すべて完了、ほかの 3 日は 2 件のうち 1 件 → 7/10 = 70%(日ごとの平均なら 63%)
    await fillMonth('2026-10', (date, w) => {
      if (w !== 2) {
        return [
          { task: 1, title: '洗濯', done: true },
          { task: 2, title: '食器洗い', done: true },
        ]
      }
      const rows = [
        { task: 1, title: '洗濯', done: true },
        { task: 2, title: '食器洗い', done: date === '2026-10-06' },
      ]
      if (date !== '2026-10-06') return rows
      return [
        ...rows,
        { task: 0, title: '網戸', done: true, once: true },
        { task: 0, title: '窓', done: true, once: true },
      ]
    })
    const { data } = await letter('2026-10')
    expect(data.week?.worst).toEqual({ days: [2], rate: 70 })
    expect(data.week?.best).toEqual({ days: [0, 1, 3, 4, 5, 6], rate: 100 })
  })

  it('同じ割合の曜日は並べて出す', async () => {
    await fillMonth('2026-10', (_, w) => [
      { task: 1, title: '洗濯', done: true },
      { task: 2, title: '食器洗い', done: w !== 2 && w !== 4 },
    ])
    const { data } = await letter('2026-10')
    expect(data.week?.worst).toEqual({ days: [2, 4], rate: 50 })
    expect(data.week?.best).toEqual({ days: [0, 1, 3, 5, 6], rate: 100 })
  })

  it('すべての曜日が同じ割合なら、いちばん高い曜日も低い曜日も出さない(ぜんぶ終わった月も)', async () => {
    await fillMonth('2026-10', () => [
      { task: 1, title: '洗濯', done: true },
      { task: 2, title: '食器洗い', done: false },
    ])
    expect((await letter('2026-10')).data.week).toEqual({ best: null, worst: null })

    await env.DB.prepare('UPDATE history SET done_at = 1').run()
    expect((await letter('2026-10')).data.week).toEqual({ best: null, worst: null })
  })

  it('どれかの曜日の記録が 1 日しかない月(記録が 10 日・13 日)は、曜日を出さない。14 日あれば出す', async () => {
    const rows = (_: string, w: number) => [{ task: 1, title: '洗濯', done: w !== 3 }]
    const oct = daysOf('2026-10')
    await fillMonth('2026-10', rows, oct.slice(0, 10))
    expect((await letter('2026-10')).data.week).toBeNull()
    await fillMonth('2026-10', rows, oct.slice(10, 13))
    expect((await letter('2026-10')).data.week).toBeNull()
    await fillMonth('2026-10', rows, oct.slice(13, 14))
    expect((await letter('2026-10')).data.week).toEqual({
      best: { days: [0, 1, 2, 4, 5, 6], rate: 100 },
      worst: { days: [3], rate: 0 },
    })
  })
})

describe('うまくいっていること・挑戦したいこと: 実施日が少ない家事', () => {
  it('実施日の割合がいちばん低い毎日の家事を、ボードにあった日数とやった日数で出す', async () => {
    // 洗濯は毎日、食器洗いは 31 日のうち 9 日、2 日に 1 度のお風呂掃除は 16 日
    await addTask(3, 'お風呂掃除')
    await fillMonth('2026-10', (date) => {
      const day = Number(date.slice(8))
      return [
        { task: 1, title: '洗濯', done: true },
        { task: 2, title: '食器洗い', done: day <= 9 },
        { task: 3, title: 'お風呂掃除', done: day % 2 === 1 },
      ]
    })
    const { data } = await letter('2026-10')
    expect(data.rarest).toEqual({ title: '食器洗い', total: 31, done: 9 })
  })

  it('2 日に 1 度の家事でも、いちばん低ければ出る', async () => {
    await addTask(3, 'お風呂掃除')
    await fillMonth('2026-10', (date) => [
      { task: 1, title: '洗濯', done: true },
      { task: 3, title: 'お風呂掃除', done: Number(date.slice(8)) % 2 === 1 },
    ])
    expect((await letter('2026-10')).data.rarest).toEqual({ title: 'お風呂掃除', total: 31, done: 16 })
  })

  it('月の途中で足した家事は、足した日からの日数で割合を出す', async () => {
    // 掃除機は 10月22日から(10 日のうち 2 日 = 20%)。食器洗いは 31 日のうち 9 日(29%)
    await addTask(4, '掃除機')
    await fillMonth('2026-10', (date) => {
      const day = Number(date.slice(8))
      const rows = [
        { task: 1, title: '洗濯', done: true },
        { task: 2, title: '食器洗い', done: day <= 9 },
      ]
      return day >= 22 ? [...rows, { task: 4, title: '掃除機', done: day <= 23 }] : rows
    })
    expect((await letter('2026-10')).data.rarest).toEqual({ title: '掃除機', total: 10, done: 2 })
  })

  it('今はもう消した家事と今日だけのタスクは出ない', async () => {
    await fillMonth('2026-10', (date) => [
      { task: 1, title: '洗濯', done: true },
      { task: 2, title: '食器洗い', done: Number(date.slice(8)) <= 20 },
      { task: 9, title: '消した家事', done: false },
      { task: 0, title: '布団干し', done: false, once: true },
    ])
    expect((await letter('2026-10')).data.rarest).toEqual({ title: '食器洗い', total: 31, done: 20 })
  })

  it('同じ割合なら、ボードの並び順で上のもの。名前は今の名前', async () => {
    await env.DB.prepare("UPDATE tasks SET sort = 0, title = '食器' WHERE id = 2").run()
    await fillMonth('2026-10', (date) => [
      { task: 1, title: '洗濯', done: Number(date.slice(8)) <= 10 },
      { task: 2, title: '食器洗い', done: Number(date.slice(8)) <= 10 },
    ])
    expect((await letter('2026-10')).data.rarest).toEqual({ title: '食器', total: 31, done: 10 })
  })

  it('すべての毎日の家事が毎日終わっていれば出さない', async () => {
    await fillMonth('2026-10', () => [
      { task: 1, title: '洗濯', done: true },
      { task: 2, title: '食器洗い', done: true },
      { task: 0, title: '布団干し', done: false, once: true },
    ])
    expect((await letter('2026-10')).data.rarest).toBeNull()
  })
})

describe('うまくいっていること・挑戦したいこと: ありがとう', () => {
  it('ありがとうは押された回数で数える(ママとパパの家事に たろう が 1 回押すと 1 回)', async () => {
    await addMember(3, 'たろう')
    await addHistory('2026-11-02', 2, '食器洗い', true, [MAMA, PAPA], { thanks: [[3, 'たろう']] })
    expect((await letter('2026-11')).data.thanks).toBe(1)
    await addHistory('2026-11-03', 1, '洗濯', true, [MAMA], { thanks: [PAPA, [3, 'たろう']] })
    expect((await letter('2026-11')).data.thanks).toBe(3)
  })

  it('ありがとうは、送った家事の日付の月に数える', async () => {
    await addHistory('2026-11-30', 1, '洗濯', true, [MAMA], { thanks: [PAPA] })
    await addHistory('2026-12-01', 1, '洗濯', true, [MAMA])
    expect((await letter('2026-11')).data.thanks).toBe(1)
    expect((await letter('2026-12')).data.thanks).toBe(0)
  })

  it('はじめてありがとうが付いた月より前の号は null(行を出さない)、その月より後で 0 回なら 0', async () => {
    await addHistory('2026-08-15', 1, '洗濯', true, [MAMA])
    await addHistory('2026-09-15', 1, '洗濯', true, [MAMA])
    await addHistory('2026-10-15', 1, '洗濯', true, [MAMA], { thanks: [PAPA] })
    await addHistory('2026-11-15', 1, '洗濯', true, [MAMA])
    expect((await letter('2026-08')).data.thanks).toBeNull()
    expect((await letter('2026-09')).data.thanks).toBeNull()
    expect((await letter('2026-10')).data.thanks).toBe(1)
    expect((await letter('2026-11')).data.thanks).toBe(0)
  })

  it('ありがとうの記録がまだ 1 件も無ければ、どの号も null', async () => {
    await addHistory('2026-11-15', 1, '洗濯', true, [MAMA])
    expect((await letter('2026-11')).data.thanks).toBeNull()
    expect((await letter('2026-12')).data.thanks).toBeNull()
  })

  it('挑戦の項目(曜日・家事・ありがとう)に、人の名前を返さない', async () => {
    await fillMonth('2026-10', (date, w) => [
      { task: 1, title: '洗濯', done: w !== 2 },
      { task: 2, title: '食器洗い', done: Number(date.slice(8)) <= 9 },
    ])
    await addHistory('2026-10-31', 9, '消した家事', true, [PAPA], { thanks: [MAMA] })
    const { data } = await letter('2026-10')
    const challenge = JSON.stringify({ week: data.week, rarest: data.rarest, thanks: data.thanks })
    expect(challenge).not.toContain('ママ')
    expect(challenge).not.toContain('パパ')
    expect(data.rarest?.title).toBe('食器洗い')
  })
})

describe('ボードのお知らせの月(GET /api/board の letterMonth)', () => {
  it('前の月に記録があれば前の月、無ければ null。月の文字列だけで、件数や名前は入らない', async () => {
    expect((await board()).data.letterMonth).toBeNull()
    await addHistory('2026-10-31', 1, '洗濯', true, [MAMA])
    expect((await board()).data.letterMonth).toBeNull()
    await addHistory('2026-11-30', 1, '洗濯', false)
    const { data } = await board()
    expect(data.letterMonth).toBe('2026-11')
    const boardKeys = Object.keys(data)
    expect(boardKeys.filter((k) => /letter/i.test(k))).toEqual(['letterMonth'])
  })

  it('ボードを返す操作の返り値にも入る', async () => {
    await addHistory('2026-11-10', 1, '洗濯', true, [MAMA])
    const { data } = await api<{ letterMonth: string | null }>('POST', '/api/tasks/1/check', { memberIds: [1] })
    expect(data.letterMonth).toBe('2026-11')
  })

  it('12月1日 3:00 はまだ 11月号を知らせず、4:00 を過ぎると知らせる', async () => {
    at('2026-11-30 12:00')
    await seed()
    await addHistory('2026-11-10', 1, '洗濯', true, [MAMA])
    at('2026-12-01 03:00')
    expect((await board()).data).toMatchObject({ date: '2026-11-30', letterMonth: null })
    at('2026-12-01 04:00')
    expect((await board()).data).toMatchObject({ date: '2026-12-01', letterMonth: '2026-11' })
  })

  it('12月31日まで 11月号を知らせ、1月1日 4:00 からは 12月号に入れ替わる', async () => {
    await addHistory('2026-11-10', 1, '洗濯', true, [MAMA])
    await addHistory('2026-12-10', 1, '洗濯', true, [MAMA])
    at('2026-12-31 23:00')
    expect((await board()).data.letterMonth).toBe('2026-11')
    at('2027-01-01 04:00')
    expect((await board()).data).toMatchObject({ date: '2027-01-01', letterMonth: '2026-12' })
  })

  it('前の月の記録が無ければ、月はじめでも知らせない', async () => {
    await addHistory('2026-10-10', 1, '洗濯', true, [MAMA])
    at('2026-12-01 05:00')
    expect((await board()).data.letterMonth).toBeNull()
  })
})
