import { test as base, expect, type Page } from '@playwright/test'

export const PASSPHRASE = 'e2e-passphrase'
export const HANAKO = 1 // e2e/seed.sql の members.id

/**
 * どのテストでも、画面の JS のエラー・console のエラー・エラーを知らせる alert が 1 つでも出たら落とす。
 * (alert は Playwright が黙って閉じるので、ここで見ないと気づけない)
 * 出るのが正しいものは、test.use({ okProblems: [...] }) で文言の一部を渡す
 */
export const test = base.extend<{ okProblems: string[] }>({
  okProblems: [[], { option: true }],
  page: async ({ page, okProblems }, use) => {
    const problems: string[] = []
    page.on('pageerror', (e) => problems.push(`JS のエラー: ${e.message}`))
    page.on('console', (m) => {
      // 合言葉を入れる前の 401 と、テストで通信を切ったときの記録は、ふつうの動き
      if (m.type() === 'error' && !/401|ERR_INTERNET_DISCONNECTED/.test(m.text())) problems.push(`console: ${m.text()}`)
    })
    page.on('dialog', async (d) => {
      if (d.type() === 'alert') problems.push(`alert: ${d.message()}`)
      await d.dismiss()
    })
    // 外の書体は読みにいかない(通信の具合でテストが落ちないように)
    await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.fulfill({ contentType: 'text/css', body: '' }))
    await use(page)
    expect(problems.filter((p) => !okProblems.some((ok) => p.includes(ok)))).toEqual([])
  },
})

/** 合言葉を入れて「私は はなこ」を選び終えた端末にする */
export async function asHanako(page: Page) {
  const res = await page.request.post('/api/login', { data: { passphrase: PASSPHRASE } })
  expect(res.ok()).toBe(true)
  await page.addInitScript((id) => localStorage.setItem('kaji_me', String(id)), HANAKO)
}

/**
 * 操作して、サーバーが受け取るまで待つ。画面は返事より先に変わるので、
 * 保存されたかは、このあと page.reload() してから確かめる
 */
export async function saved(page: Page, action: () => Promise<void>) {
  const done = page.waitForResponse((r) => r.request().method() !== 'GET' && r.url().includes('/api/'))
  await action()
  expect((await done).ok()).toBe(true)
}

/** 長押し(画面は 0.5 秒で長押しとみなす) */
export const LONG_PRESS = { delay: 800 }

export { expect }
