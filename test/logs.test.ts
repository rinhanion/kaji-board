import { env } from 'cloudflare:test'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api, authCookie, daysAgo, request, rewindBoardDate, runCron, seed, today, withFailure } from './helpers'

const log = vi.spyOn(console, 'log').mockImplementation(() => {})
const error = vi.spyOn(console, 'error').mockImplementation(() => {})
/** 出たログ(1 件 = 1 つのオブジェクト) */
const logs = () => [...log.mock.calls, ...error.mock.calls].map(([entry]) => entry)

beforeEach(async () => {
  await seed()
  log.mockClear()
  error.mockClear()
})

describe('予想しないエラー', () => {
  it('日本語の JSON を 500 で返し、場所と理由をログに出す', async () => {
    await withFailure('UPDATE ON tasks', async () => {
      const { status, data } = await api('POST', '/api/tasks/1/check', { memberId: 1 })
      expect(status).toBe(500)
      expect(data.error).toBe('サーバーでエラーが起きました。少し待ってから、もう一度ためしてください')
    })
    expect(logs()).toEqual([
      {
        event: 'api_error',
        method: 'POST',
        path: '/api/tasks/1/check',
        error: expect.stringContaining('test_fail の失敗'),
        stack: expect.any(String),
      },
    ])
  })

  it('ログに、合言葉・Cookie・家族や家事の名前・問い合わせの文字列を出さない', async () => {
    const cookie = await authCookie()
    await withFailure('INSERT ON members', () =>
      request('POST', '/api/members?name=ひみつの名前', { body: { name: 'ひみつの名前' }, cookie }),
    )
    await withFailure('INSERT ON tasks', () =>
      request('POST', '/api/tasks', { body: { title: 'ひみつの家事', kind: 'once' }, cookie }),
    )
    await rewindBoardDate(daysAgo(1))
    await withFailure('INSERT ON history', () => request('GET', '/api/board', { cookie }))
    await runCron()
    const text = JSON.stringify(logs())
    expect(logs()).toHaveLength(5) // api_error 3 件と、リセットの失敗・成功
    for (const secret of [env.FAMILY_PASSPHRASE, cookie.split('=')[1], 'ひみつ', 'ママ', '洗濯'])
      expect(text).not.toContain(secret)
    expect(text).not.toContain(encodeURIComponent('ひみつ'))
  })

  it('ふつうの断り(401・400・404)は、ログに出さない', async () => {
    expect((await request('GET', '/api/board')).status).toBe(401)
    expect((await api('POST', '/api/tasks', { title: '' })).status).toBe(400)
    expect((await api('GET', '/api/nothing')).status).toBe(404)
    expect(logs()).toEqual([])
  })
})

describe('リセットの結果', () => {
  it('Cron でリセットしたら、日付と写した件数を出す', async () => {
    await rewindBoardDate(daysAgo(1))
    await runCron()
    expect(logs()).toEqual([{ event: 'reset', by: 'cron', from: daysAgo(1), to: today(), archived: 2 }])
  })

  it('最初のアクセスでリセットしたら 1 回だけ出し、あとの Cron は済んでいたことを出す', async () => {
    await rewindBoardDate(daysAgo(3))
    await api('GET', '/api/board')
    await api('GET', '/api/board')
    await runCron()
    expect(logs()).toEqual([
      { event: 'reset', by: 'access', from: daysAgo(3), to: today(), archived: 2 },
      { event: 'reset_skipped', by: 'cron', date: today() },
    ])
  })

  it('同時にアクセスしても、リセットのログは 1 件', async () => {
    await rewindBoardDate(daysAgo(1))
    await Promise.all(Array.from({ length: 5 }, () => api('GET', '/api/board')))
    expect(logs()).toEqual([{ event: 'reset', by: 'access', from: daysAgo(1), to: today(), archived: 2 }])
  })

  it('Cron のリセットが失敗したら、理由を出す', async () => {
    await rewindBoardDate(daysAgo(1))
    await withFailure('INSERT ON history', async () => {
      await expect(runCron()).rejects.toThrow()
    })
    expect(logs()).toEqual([
      {
        event: 'reset_failed',
        by: 'cron',
        from: daysAgo(1),
        to: today(),
        error: expect.stringContaining('test_fail の失敗'),
        stack: expect.any(String),
      },
    ])
  })
})
