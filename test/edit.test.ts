// 家事と家族を、足す・名前を変える・消す・並べ替える(設定の画面と ＋ の操作)
import { env } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import { api, authCookie, find, request, seed } from './helpers'

type Board = {
  tasks: { id: number; title: string; kind: string }[]
  members: { id: number; name: string }[]
  createdId?: number
  error?: string
}

beforeEach(seed)

const titles = (b: Board) => b.tasks.map((t) => t.title)
const memberNames = (b: Board) => b.members.map((m) => m.name)
const count = async (table: string) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n

const TITLE_ERROR = '1〜40文字で入力してください'
const NAME_ERROR = '1〜12文字で入力してください'

// 名前に使えない値。文字数の上限は家事と家族でちがう
const badTexts = (max: number): [string, unknown][] => [
  ['空', ''],
  ['空白だけ', ' 　 '],
  ['長すぎる', 'あ'.repeat(max + 1)],
  ['絵文字で長すぎる', '🧺'.repeat(max + 1)],
  ['文字でない', 123],
  ['無い', undefined],
]

describe('家事を足す', () => {
  it('毎日の家事は、毎日の家事の最後に並ぶ', async () => {
    await api('POST', '/api/tasks', { title: '布団を干す', kind: 'once' })
    const { status, data } = await api<Board>('POST', '/api/tasks', { title: 'ゴミ出し', kind: 'daily' })
    expect(status).toBe(200)
    expect(titles({ ...data, tasks: data.tasks.filter((t) => t.kind === 'daily') })).toEqual([
      '洗濯',
      '食器洗い',
      'ゴミ出し',
    ])
  })

  it('並べ替えたあとに足しても、最後に並ぶ', async () => {
    await api('POST', '/api/tasks/reorder', { ids: [2, 1] })
    const { data } = await api<Board>('POST', '/api/tasks', { title: 'ゴミ出し', kind: 'daily' })
    expect(titles(data)).toEqual(['食器洗い', '洗濯', 'ゴミ出し'])
  })

  it('種類が無い・知らない種類なら、今日だけのタスクになる', async () => {
    await api('POST', '/api/tasks', { title: '布団を干す' })
    const { data } = await api('POST', '/api/tasks', { title: '電球を替える', kind: 'weekly' })
    expect(find(data.tasks, '布団を干す').kind).toBe('once')
    expect(find(data.tasks, '電球を替える').kind).toBe('once')
  })

  it('前後の空白は取り、あいだの空白は 1 つにまとめる', async () => {
    const { data } = await api<Board>('POST', '/api/tasks', { title: ' 　お風呂 　掃除 ', kind: 'daily' })
    expect(titles(data)).toContain('お風呂 掃除')
  })

  it.each(['あ', '🧺'])('「%s」が 40 文字までなら足せる', async (ch) => {
    const { status, data } = await api<Board>('POST', '/api/tasks', { title: ch.repeat(40), kind: 'daily' })
    expect(status).toBe(200)
    expect(titles(data)).toContain(ch.repeat(40))
  })

  it.each(badTexts(40))('名前が%sと、足さずに断る', async (_, title) => {
    const { status, data } = await api('POST', '/api/tasks', { title, kind: 'daily' })
    expect(status).toBe(400)
    expect(data.error).toBe(TITLE_ERROR)
    expect(await count('tasks')).toBe(2)
  })
})

describe('家事の名前を変える', () => {
  it('その家事だけ名前が変わり、完了とやった人はそのまま', async () => {
    await api('POST', '/api/tasks/1/check', { memberIds: [1] })
    const { status, data } = await api('PATCH', '/api/tasks/1', { title: ' 洗濯と乾燥 ' })
    expect(status).toBe(200)
    const t = find(data.tasks, '洗濯と乾燥')
    expect(t.id).toBe(1)
    expect(t.doneAt).not.toBeNull()
    expect(t.doers.map((d) => d.name)).toEqual(['ママ'])
    expect(find(data.tasks, '食器洗い').id).toBe(2)
  })

  it.each(badTexts(40))('名前が%sと、変えずに断る', async (_, title) => {
    const { status, data } = await api('PATCH', '/api/tasks/1', { title })
    expect(status).toBe(400)
    expect(data.error).toBe(TITLE_ERROR)
    expect(titles((await api<Board>('GET', '/api/board')).data)).toEqual(['洗濯', '食器洗い'])
  })

  it('無い家事なら、何も変わらない', async () => {
    const { data } = await api<Board>('PATCH', '/api/tasks/999', { title: 'ゴミ出し' })
    expect(titles(data)).toEqual(['洗濯', '食器洗い'])
  })
})

describe('家事を消す', () => {
  it('やった人と「ありがとう」も一緒に消え、ほかの家事のぶんは残る', async () => {
    for (const id of [1, 2]) {
      await api('POST', `/api/tasks/${id}/check`, { memberIds: [1] })
      await api('POST', `/api/tasks/${id}/thanks`, { memberId: 2, on: true })
    }
    const { status, data } = await api<Board>('DELETE', '/api/tasks/1')
    expect(status).toBe(200)
    expect(titles(data)).toEqual(['食器洗い'])
    for (const table of ['task_doers', 'task_thanks']) {
      const { results } = await env.DB.prepare(`SELECT task_id FROM ${table}`).all()
      expect(results).toEqual([{ task_id: 2 }])
    }
  })

  it('無い家事なら、何も消えない', async () => {
    const { status, data } = await api<Board>('DELETE', '/api/tasks/999')
    expect(status).toBe(200)
    expect(titles(data)).toEqual(['洗濯', '食器洗い'])
  })
})

describe('毎日の家事を並べ替える', () => {
  it('送った順に並ぶ', async () => {
    await api('POST', '/api/tasks', { title: 'ゴミ出し', kind: 'daily' })
    const id = find((await api('GET', '/api/board')).data.tasks, 'ゴミ出し').id
    const { status, data } = await api<Board>('POST', '/api/tasks/reorder', { ids: [id, 2, 1] })
    expect(status).toBe(200)
    expect(titles(data)).toEqual(['ゴミ出し', '食器洗い', '洗濯'])
  })

  it('消された家事の番号が混ざっていても、ほかは並ぶ', async () => {
    const { status, data } = await api<Board>('POST', '/api/tasks/reorder', { ids: [2, 999, 1] })
    expect(status).toBe(200)
    expect(titles(data)).toEqual(['食器洗い', '洗濯'])
  })

  it('今日だけのタスクの番号を送っても、並びの値は変わらない', async () => {
    await api('POST', '/api/tasks', { title: '布団を干す', kind: 'once' })
    const sortOf = () => env.DB.prepare("SELECT id, sort FROM tasks WHERE kind = 'once'").first<{ id: number }>()
    const before = await sortOf()
    const { status, data } = await api<Board>('POST', '/api/tasks/reorder', { ids: [2, 1, before?.id] })
    expect(status).toBe(200)
    expect(titles(data).slice(0, 2)).toEqual(['食器洗い', '洗濯'])
    expect(await sortOf()).toEqual(before)
  })

  it('200 件までは受け取る', async () => {
    const ids = [2, 1, ...Array.from({ length: 198 }, (_, i) => 1000 + i)]
    const { status, data } = await api<Board>('POST', '/api/tasks/reorder', { ids })
    expect(status).toBe(200)
    expect(titles(data)).toEqual(['食器洗い', '洗濯'])
  })

  it.each<[string, unknown]>([
    ['無い', undefined],
    ['空の並び', []],
    ['並びでない', '2,1'],
    ['文字が混ざった並び', [2, 'abc', 1]],
    ['数字の文字が混ざった並び', [2, '1']],
    ['null が混ざった並び', [2, null, 1]],
    ['小数が混ざった並び', [2, 1.5, 1]],
    ['0 が混ざった並び', [2, 0, 1]],
    ['マイナスが混ざった並び', [2, -1, 1]],
    ['大きすぎる数が混ざった並び', [2, 1e300, 1]],
    ['201 件の並び', [2, 1, ...Array.from({ length: 199 }, (_, i) => 1000 + i)]],
  ])('ids が%sなら、並びを変えずに断る', async (_, ids) => {
    const { status, data } = await api('POST', '/api/tasks/reorder', { ids })
    expect(status).toBe(400)
    expect(data.error).toBe('並び順を受け取れませんでした')
    expect(titles((await api<Board>('GET', '/api/board')).data)).toEqual(['洗濯', '食器洗い'])
  })

  it('本文が null でも、サーバーのエラーにならない', async () => {
    expect((await api('POST', '/api/tasks/reorder', null)).status).toBe(400)
  })
})

describe('家族を足す・名前を変える', () => {
  it('足した家族は最後に並び、その番号が返る', async () => {
    const { status, data } = await api<Board>('POST', '/api/members', { name: ' たろう ' })
    expect(status).toBe(200)
    expect(memberNames(data)).toEqual(['ママ', 'パパ', 'たろう'])
    expect(data.createdId).toBe(data.members[2].id)
  })

  it('名前を変えても、並びと番号はそのまま', async () => {
    const { status, data } = await api<Board>('PATCH', '/api/members/1', { name: ' お 　母さん ' })
    expect(status).toBe(200)
    expect(data.members.map((m) => [m.id, m.name])).toEqual([
      [1, 'お 母さん'],
      [2, 'パパ'],
    ])
  })

  it.each(['あ', '👩'])('「%s」が 12 文字までなら使える', async (ch) => {
    const name = ch.repeat(12)
    expect(memberNames((await api<Board>('POST', '/api/members', { name })).data)).toContain(name)
    expect(memberNames((await api<Board>('PATCH', '/api/members/1', { name })).data)[0]).toBe(name)
  })

  it.each(badTexts(12))('名前が%sと、足さずに断る', async (_, name) => {
    const { status, data } = await api('POST', '/api/members', { name })
    expect(status).toBe(400)
    expect(data.error).toBe(NAME_ERROR)
    expect(await count('members')).toBe(2)
  })

  // 「無い」は、色だけを変えるときの形なので除く(名前も色も無いときは colors.test.ts)
  it.each(badTexts(12).filter(([, v]) => v !== undefined))('名前が%sと、変えずに断る', async (_, name) => {
    const { status, data } = await api('PATCH', '/api/members/1', { name })
    expect(status).toBe(400)
    expect(data.error).toBe(NAME_ERROR)
    expect(memberNames((await api<Board>('GET', '/api/board')).data)).toEqual(['ママ', 'パパ'])
  })
})

it('合言葉の無い端末からは、家事も家族も変えられない', async () => {
  const calls: [string, string, unknown][] = [
    ['POST', '/api/tasks', { title: 'x', kind: 'daily' }],
    ['PATCH', '/api/tasks/1', { title: 'x' }],
    ['DELETE', '/api/tasks/1', undefined],
    ['POST', '/api/tasks/reorder', { ids: [2, 1] }],
    ['POST', '/api/members', { name: 'x' }],
    ['PATCH', '/api/members/1', { name: 'x' }],
    ['DELETE', '/api/members/1', undefined],
  ]
  for (const [method, path, body] of calls) expect((await request(method, path, { body })).status).toBe(401)
  const res = await request('GET', '/api/board', { cookie: await authCookie() })
  const board = (await res.json()) as Board
  expect(titles(board)).toEqual(['洗濯', '食器洗い'])
  expect(memberNames(board)).toEqual(['ママ', 'パパ'])
})
