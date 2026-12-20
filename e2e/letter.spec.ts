import type { Page } from '@playwright/test'
import { asHanako, expect, PASSPHRASE, test } from './helpers'

// ありがとう通信のページと、ボードのお知らせ。数え方や月の区切りは test/letter.test.ts が API で確かめている。
// テストを走らせる日に左右されないよう、今月・前の月はサーバーの返す日付から決める
// (e2e/seed.sql は、前の月の 1 日にも記録を入れてあるので、前の月の号がいつもある)

/** サーバーの今日の日付から、今月・前の月・前の前の月(YYYY-MM)を求める */
async function months(page: Page) {
  const res = await page.request.get('/api/board')
  expect(res.ok()).toBe(true)
  const { date, letterMonth } = (await res.json()) as { date: string; letterMonth: string | null }
  const shift = (ym: string, n: number) => {
    const [y, m] = ym.split('-').map(Number)
    const i = y * 12 + (m - 1) + n
    return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`
  }
  const now = date.slice(0, 7)
  const prev = shift(now, -1)
  expect(letterMonth).toBe(prev) // seed.sql で前の月に記録がある
  return { now, prev, older: shift(now, -2), label: (ym: string) => `${Number(ym.slice(5))}月号` }
}

const notice = (page: Page) => page.locator('#notice')

// その号の URL(静的ファイルの配信は /letter.html を /letter に移すので、どちらでもよい)
const issueUrl = (month: string) => new RegExp(`/letter(\\.html)?\\?month=${month}$`)

// ---------- ありがとう通信のページ ----------

test('設定の「ありがとう通信を読む」から前の月の号が開き、‹ › で今月(途中)まで動ける', async ({ page }) => {
  await asHanako(page)
  const m = await months(page)
  await page.goto('/')
  await page.getByRole('button', { name: '家事を編集' }).tap()
  await page.getByRole('link', { name: 'ありがとう通信を読む' }).tap()

  await expect(page.getByRole('heading', { name: 'ありがとう通信' })).toBeVisible()
  await expect(page.locator('#issue-month')).toHaveText(`${m.prev.slice(0, 4)}年 ${m.label(m.prev)}`)
  await expect(page.locator('#people .lt-card')).toHaveCount(1)
  await expect(page.locator('#people')).toContainText('はなこ')
  await expect(page.locator('#error')).toBeHidden()
  await expect(page).toHaveURL(issueUrl(m.prev))

  // 前の月が記録のある最初の月なので、‹ は押せない
  await expect(page.getByRole('button', { name: '前の号' })).toBeDisabled()
  await page.getByRole('button', { name: '次の号' }).tap()
  await expect(page.locator('#issue-month')).toHaveText(`${m.now.slice(0, 4)}年 ${m.label(m.now)}(途中)`)
  await expect(page.getByRole('button', { name: '次の号' })).toBeDisabled()
  await expect(page).toHaveURL(issueUrl(m.now))

  await page.getByRole('button', { name: '前の号' }).tap()
  await expect(page.locator('#issue-month')).toHaveText(`${m.prev.slice(0, 4)}年 ${m.label(m.prev)}`)
  await expect(page.locator('#people')).toContainText('はなこ')
})

test('集計の画面の上の「ありがとう通信を読む」から開ける', async ({ page }) => {
  await asHanako(page)
  await page.goto('/stats.html')
  await page.getByRole('link', { name: 'ありがとう通信を読む' }).tap()
  await expect(page.getByRole('heading', { name: 'ありがとう通信' })).toBeVisible()
  await expect(page.locator('#people')).toContainText('はなこ')
  await expect(page.locator('#error')).toBeHidden()
})

test('「これまでの号を見る」で、今月(途中)から新しい順に月の名前だけが並び、選んだ号が開く', async ({ page }) => {
  await asHanako(page)
  const m = await months(page)
  await page.goto('/letter.html')
  await expect(page.locator('#issue-month')).toContainText(m.label(m.prev))
  await page.getByRole('button', { name: 'これまでの号を見る' }).tap()

  await expect(page.getByRole('heading', { name: 'これまでの号' })).toBeVisible()
  const rows = page.locator('#backnumbers button')
  await expect(rows).toHaveCount(2) // 記録のある最初の月(前の月)から今月まで
  await expect(rows.nth(0)).toHaveText(`${m.label(m.now)}途中`)
  await expect(rows.nth(1)).toHaveText(m.label(m.prev))
  // 今開いている号に印
  await expect(rows.nth(1)).toHaveAttribute('aria-current', 'true')
  await expect(rows.nth(0)).not.toHaveAttribute('aria-current', /.*/)
  // 年の見出し(1月なら、前の年の見出しも入る)
  const years = [...new Set([m.now, m.prev].map((ym) => `${Number(ym.slice(0, 4))}年`))]
  await expect(page.locator('#backnumbers .lt-year')).toHaveText(years)
  // 件数などの数は並べない
  await expect(page.locator('#backnumbers')).not.toContainText(/件|回|%/)

  await rows.nth(0).tap()
  await expect(page.getByRole('heading', { name: 'これまでの号' })).toBeHidden()
  await expect(page.locator('#issue-month')).toContainText(`${m.label(m.now)}(途中)`)
  await expect(page).toHaveURL(issueUrl(m.now))
  // そこからも ‹ で 1 号ずつ動ける
  await page.getByRole('button', { name: '前の号' }).tap()
  await expect(page.locator('#issue-month')).toContainText(m.label(m.prev))
  await expect(page.locator('#people')).toContainText('はなこ')
})

test('これまでの号から別の号を選んでブラウザで戻ると、見出しの号が URL の号に戻り、‹ › もそこから動く', async ({
  page,
}) => {
  await asHanako(page)
  const m = await months(page)
  const issueMonth = page.locator('#issue-month')
  const pick = async (label: string) => {
    await page.getByRole('button', { name: 'これまでの号を見る' }).tap()
    await page.locator('#backnumbers button').filter({ hasText: label }).tap()
    await expect(page.getByRole('heading', { name: 'これまでの号' })).toBeHidden()
  }

  // 前の月の号 → 一覧で今月を選ぶ → 戻る: 前の月の号に戻る
  await page.goto('/letter.html')
  await expect(issueMonth).toHaveText(`${m.prev.slice(0, 4)}年 ${m.label(m.prev)}`)
  await pick(m.label(m.now))
  await expect(issueMonth).toContainText(`${m.label(m.now)}(途中)`)
  await page.goBack()
  await expect(page).toHaveURL(issueUrl(m.prev))
  await expect(issueMonth).toHaveText(`${m.prev.slice(0, 4)}年 ${m.label(m.prev)}`)
  await expect(page.getByRole('heading', { name: 'これまでの号' })).toBeHidden()
  // 前の月は記録のある最初の月なので ‹ は押せず、› で 1 つ次の今月へ
  await expect(page.getByRole('button', { name: '前の号' })).toBeDisabled()
  await page.getByRole('button', { name: '次の号' }).tap()
  await expect(issueMonth).toContainText(`${m.label(m.now)}(途中)`)
  await expect(page).toHaveURL(issueUrl(m.now))

  // 今月の号 → 一覧で前の月を選ぶ → 戻る: 今月の号に戻り、‹ で 1 つ前の前の月が開く
  await pick(m.label(m.prev))
  await expect(issueMonth).toHaveText(`${m.prev.slice(0, 4)}年 ${m.label(m.prev)}`)
  await page.goBack()
  await expect(page).toHaveURL(issueUrl(m.now))
  await expect(issueMonth).toContainText(`${m.label(m.now)}(途中)`)
  await page.getByRole('button', { name: '前の号' }).tap()
  await expect(issueMonth).toHaveText(`${m.prev.slice(0, 4)}年 ${m.label(m.prev)}`)
  await expect(page).toHaveURL(issueUrl(m.prev))
  await expect(page.locator('#people')).toContainText('はなこ')
})

test('名前を選んでいない端末でも、同じ号が同じように出る', async ({ page }) => {
  const res = await page.request.post('/api/login', { data: { passphrase: PASSPHRASE } })
  expect(res.ok()).toBe(true)
  const m = await months(page)
  await page.goto('/letter.html')
  await expect(page.locator('#issue-month')).toContainText(m.label(m.prev))
  await expect(page.locator('#people .lt-card')).toHaveCount(1)
  await expect(page.locator('#people')).toContainText('はなこ')
})

test('合言葉の無い端末で開くと、ボードの合言葉の画面に移る', async ({ page }) => {
  await page.goto('/letter.html')
  await expect(page).toHaveURL(/\/$/)
  await expect(page.getByLabel('家族の合言葉')).toBeVisible()
  await expect(notice(page)).toBeHidden()
})

// ---------- ボードのお知らせ ----------

test('はじめての端末では前の月の号のお知らせが出て、「読む」でその号が開き、戻るともう出ない', async ({ page }) => {
  await asHanako(page)
  const m = await months(page)
  await page.goto('/')
  await expect(notice(page)).toBeVisible()
  await expect(notice(page)).toContainText(`ありがとう通信 ${m.label(m.prev)}ができました`)
  // 家族の名前は出さない
  await expect(notice(page)).not.toContainText('はなこ')

  await notice(page).getByRole('link', { name: '読む' }).tap()
  await expect(page).toHaveURL(issueUrl(m.prev))
  await expect(page.locator('#issue-month')).toContainText(m.label(m.prev))

  await page.goBack()
  await expect(page.getByRole('heading', { name: '今日の家事' })).toBeVisible()
  await expect(notice(page)).toBeHidden()
  await page.reload()
  await expect(page.locator('#list .card')).toHaveCount(5)
  await expect(notice(page)).toBeHidden()
})

test('お知らせを × で閉じると消え、再読み込みしても出ない', async ({ page }) => {
  await asHanako(page)
  await page.goto('/')
  await expect(notice(page)).toBeVisible()
  await page.getByRole('button', { name: 'お知らせを閉じる' }).tap()
  await expect(notice(page)).toBeHidden()

  await page.reload()
  await expect(page.locator('#list .card')).toHaveCount(5)
  await expect(notice(page)).toBeHidden()
  await page.goto('/stats.html')
  await page.goto('/')
  await expect(page.locator('#list .card')).toHaveCount(5)
  await expect(notice(page)).toBeHidden()
})

test('設定から前の月の号を開いたあとは、ボードにお知らせが出ない', async ({ page }) => {
  await asHanako(page)
  const m = await months(page)
  await page.goto('/')
  await expect(notice(page)).toBeVisible()
  await page.getByRole('button', { name: '家事を編集' }).tap()
  await page.getByRole('link', { name: 'ありがとう通信を読む' }).tap()
  await expect(page.locator('#issue-month')).toContainText(m.label(m.prev))

  await page.goto('/')
  await expect(page.locator('#list .card')).toHaveCount(5)
  await expect(notice(page)).toBeHidden()
})

test('前の前の月の号を閉じた端末では、月が変わったのでお知らせが出る。前の月の号を閉じた端末では出ない', async ({
  page,
}) => {
  await asHanako(page)
  const m = await months(page)
  await page.addInitScript((month) => localStorage.setItem('kaji_letter_seen', month), m.older)
  await page.goto('/')
  await expect(notice(page)).toContainText(`ありがとう通信 ${m.label(m.prev)}ができました`)

  await page.addInitScript((month) => localStorage.setItem('kaji_letter_seen', month), m.prev)
  await page.reload()
  await expect(page.locator('#list .card')).toHaveCount(5)
  await expect(notice(page)).toBeHidden()
})

test('‹ で過去の日を見ている間はお知らせが出ず、「今日に戻る」で出る', async ({ page }) => {
  await asHanako(page)
  await page.goto('/')
  await expect(notice(page)).toBeVisible()

  await page.getByRole('button', { name: '前の日' }).tap()
  await expect(page.locator('#past-bar')).toBeVisible()
  await expect(notice(page)).toBeHidden()

  await page.getByRole('button', { name: '今日に戻る' }).tap()
  await expect(page.locator('#past-bar')).toBeHidden()
  await expect(notice(page)).toBeVisible()
})
