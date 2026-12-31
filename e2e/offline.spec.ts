import type { Page, Route } from '@playwright/test'
import { asHanako, expect, test } from './helpers'

// 通信できないときの操作(#20)。英語の alert が出たら、helpers の page が落とす

const card = (page: Page, title: string) => page.locator('#list .card').filter({ hasText: title })
const DISCONNECTED = 'internetdisconnected'

/** 通信(はじめは今日の家事のチェック)を手元で止めておく。止めた順に held に入るので、あとで通すか切る */
async function hold(page: Page, url: string | RegExp = '**/api/tasks/*/check') {
  const held: Route[] = []
  await page.route(url, (r) => {
    held.push(r)
  })
  return held
}

test('通信できないときに家事をタップすると、画面が元に戻って「通信できません」が出る', async ({ page, context }) => {
  await asHanako(page)
  await page.goto('/')
  const vacuum = card(page, '掃除機')
  await expect(vacuum).toHaveAttribute('aria-pressed', 'false')

  await context.setOffline(true)
  await vacuum.tap()
  await expect(page.locator('#offline')).toBeVisible()
  await expect(vacuum).toHaveAttribute('aria-pressed', 'false')
  await expect(page.locator('#toast')).toBeHidden() // 届いていない操作の「元に戻す」は出さない

  // つながると、自動で消える。操作は届いていない
  await context.setOffline(false)
  await expect(page.locator('#offline')).toBeHidden()
  await page.reload()
  await expect(vacuum).toHaveAttribute('aria-pressed', 'false')
})

test('続けてタップした 2 つがどちらも届かなければ、どちらも元に戻る', async ({ page }) => {
  await asHanako(page)
  await page.goto('/')
  const held = await hold(page)
  const vacuum = card(page, '掃除機')
  const cat = card(page, '猫のごはん')
  await vacuum.tap()
  await cat.tap()
  await expect.poll(() => held.length).toBe(2)

  // 先の 1 つが切れても、まだ送っている途中のほうは完了のまま
  await held[0].abort(DISCONNECTED)
  await expect(vacuum).toHaveAttribute('aria-pressed', 'false')
  await expect(cat).toHaveAttribute('aria-pressed', 'true')

  await held[1].abort(DISCONNECTED)
  await expect(cat).toHaveAttribute('aria-pressed', 'false')
  await expect(vacuum).toHaveAttribute('aria-pressed', 'false')
})

test('続けてタップして片方だけ届いたら、届いたほうは完了のまま残る', async ({ page }) => {
  await asHanako(page)
  await page.goto('/')
  const held = await hold(page)
  const vacuum = card(page, '掃除機')
  const cat = card(page, '猫のごはん')
  await vacuum.tap()
  await cat.tap()
  await expect.poll(() => held.length).toBe(2)

  const arrived = page.waitForResponse((r) => r.url().endsWith('/check'))
  await held[0].continue()
  await (await arrived).finished()
  await held[1].abort(DISCONNECTED)
  await expect(cat).toHaveAttribute('aria-pressed', 'false')
  await expect(vacuum).toHaveAttribute('aria-pressed', 'true')

  // ほかのテストのために戻す
  const id = await page.locator('#list .item').filter({ hasText: '掃除機' }).getAttribute('data-id')
  expect((await page.request.post(`/api/tasks/${id}/uncheck`)).ok()).toBe(true)
})

test('通信できないときに過去の日へ移ると「通信できません」が出て、つながると記録が出る', async ({ page, context }) => {
  await asHanako(page)
  await page.goto('/')
  await expect(page.locator('#list .card')).not.toHaveCount(0)
  await context.setOffline(true)
  await page.locator('#prev-day').tap()
  await expect(page.locator('#offline')).toBeVisible()
  await context.setOffline(false)
  await expect(page.locator('#offline')).toBeHidden()
  await expect(card(page, '洗濯')).toHaveAttribute('aria-pressed', 'true')
})

test('通信できないときに足した「今日だけのタスク」は、一覧に残らない', async ({ page, context }) => {
  await asHanako(page)
  await page.goto('/')
  await expect(page.locator('#list .card')).not.toHaveCount(0)
  await context.setOffline(true)
  await page.locator('#fab').tap()
  await page.locator('#add-title').fill('届かないタスク')
  await page.locator('#add-title').press('Enter')
  await expect(page.locator('#offline')).toBeVisible()
  await expect(card(page, '届かないタスク')).toHaveCount(0)
})

test('過去の日の家事が届かなければ、その日の一覧のまま元に戻る', async ({ page, context }) => {
  await asHanako(page)
  await page.goto('/')
  // ‹ を続けて押し、きのうの返事が 2 日前より あとに届いたとき
  const held = await hold(page, /\/api\/history\/\d{4}-/)
  await page.locator('#prev-day').tap()
  await page.locator('#prev-day').tap()
  await expect.poll(() => held.length).toBe(2)
  await held[1].continue()
  const laundry = card(page, '洗濯')
  await expect(laundry).toHaveAttribute('aria-pressed', 'true')
  const late = page.waitForResponse((r) => r.url() === held[0].request().url())
  await held[0].continue()
  await (await late).finished()

  await context.setOffline(true)
  await laundry.tap()
  await expect(page.locator('#offline')).toBeVisible()
  await expect(laundry).toHaveAttribute('aria-pressed', 'true')
})

test('あとの操作が届かず、先の操作があとから届いたら、届いた内容が出る', async ({ page }) => {
  await asHanako(page)
  await page.goto('/')
  const adds = await hold(page, '**/api/tasks')
  const checks = await hold(page)
  await page.locator('#fab').tap()
  await page.locator('#add-title').fill('あとで届く')
  await page.locator('#add-title').press('Enter')
  await card(page, '掃除機').tap()
  await expect.poll(() => adds.length + checks.length).toBe(2)
  await checks[0].abort(DISCONNECTED)
  await expect(card(page, '掃除機')).toHaveAttribute('aria-pressed', 'false')
  await adds[0].continue()

  // 仮の行(負の番号)のまま残らない
  const item = page.locator('#list .item').filter({ hasText: 'あとで届く' })
  await expect(item).toHaveAttribute('data-id', /^\d+$/)

  // ほかのテストのために消す
  await page.unroute('**/api/tasks')
  const id = await item.getAttribute('data-id')
  expect((await page.request.delete(`/api/tasks/${id}`)).ok()).toBe(true)
})

test('今日の操作の返事を待つ間に、きのうの操作が届かなくても、今日の操作は消えない', async ({ page }) => {
  await asHanako(page)
  await page.goto('/')
  const today = await hold(page)
  const yesterday = await hold(page, '**/api/history/*/uncheck')
  await card(page, '掃除機').tap()
  await page.locator('#prev-day').tap()
  await card(page, '洗濯').tap()
  await expect.poll(() => today.length + yesterday.length).toBe(2)
  await yesterday[0].abort(DISCONNECTED)
  await expect(card(page, '洗濯')).toHaveAttribute('aria-pressed', 'true')
  await page.locator('#today-btn').tap()
  await expect(card(page, '掃除機')).toHaveAttribute('aria-pressed', 'true')
  await today[0].abort(DISCONNECTED)
  await expect(card(page, '掃除機')).toHaveAttribute('aria-pressed', 'false')
})

test.describe('サーバーのエラーのとき', () => {
  test.use({ okProblems: ['ためしのエラー', 'status of 500'] })

  test('読み直しもできなければ、画面が元に戻る', async ({ page }) => {
    await asHanako(page)
    await page.goto('/')
    await expect(page.locator('#list .card')).not.toHaveCount(0)
    await page.route('**/api/tasks/*/check', (r) => r.fulfill({ status: 500, json: { error: 'ためしのエラー' } }))
    await page.route('**/api/board', (r) => r.abort(DISCONNECTED))
    const alerted = page.waitForEvent('dialog')
    await card(page, '掃除機').tap()
    await alerted
    await expect(card(page, '掃除機')).toHaveAttribute('aria-pressed', 'false')
    await expect(page.locator('#toast')).toBeHidden()
  })
})

test.describe('設定を開いているとき', () => {
  // 「通信できません」の帯は設定の裏に隠れるので、alert で知らせる
  const message = '通信できません。つながってから、もう一度お試しください'
  test.use({ okProblems: [message] })

  test('通信できないと日本語で知らせて、並べ替えが元に戻る', async ({ page, context }) => {
    await asHanako(page)
    await page.goto('/')
    await page.locator('#edit-btn').tap()
    const names = () =>
      page.locator('#edit-chores input').evaluateAll((a) => a.map((x) => (x as HTMLInputElement).value))
    const before = await names()
    expect(before.length).toBeGreaterThan(1)

    await context.setOffline(true)
    const alerted = page.waitForEvent('dialog')
    await page.locator('#edit-chores').getByRole('button', { name: /下/ }).first().tap()
    expect((await alerted).message()).toBe(message)
    await expect.poll(names).toEqual(before)
  })
})
