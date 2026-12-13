import { asHanako, expect, test } from './helpers'

// 数え方は test/ が API で確かめている。ここでは、ページの入口と、描ききれることを見る
// (JS や console のエラーは helpers.ts がどのテストでも見ている)

test('集計のページが、エラーなく開く', async ({ page }) => {
  await asHanako(page)
  await page.goto('/')
  await page.getByRole('button', { name: '家事を編集' }).tap()
  await page.getByRole('link', { name: '集計を見る' }).tap()

  await expect(page.getByRole('heading', { name: '家事の集計' })).toBeVisible()
  await expect(page.locator('#content')).toBeVisible()
  await expect(page.locator('#rate')).toHaveText('80') // seed.sql の 10 件のうち 8 件
  await expect(page.locator('#people')).toContainText('はなこ')
  // いちばん下の節まで描けている
  await expect(page.locator('#chores > li')).toHaveCount(5)
  await expect(page.locator('#error')).toBeHidden()

  for (const range of ['7日', 'ぜんぶ']) {
    await page.getByRole('radio', { name: range }).tap()
    await expect(page.getByRole('radio', { name: range })).toHaveAttribute('aria-checked', 'true')
    await expect(page.locator('#loading')).toBeHidden()
    await expect(page.locator('#rate')).toHaveText('80')
  }
})

test('ごほうびのページが、エラーなく開く', async ({ page }) => {
  await asHanako(page)
  await page.goto('/')
  await page.locator('#me-points').tap()

  await expect(page.getByRole('heading', { name: 'ごほうび' })).toBeVisible()
  await expect(page.locator('#people > li')).toHaveCount(2)
  await expect(page.locator('#people')).toContainText('はなこ')
  await expect(page.getByRole('heading', { name: '使った記録' })).toBeVisible()
  await expect(page.locator('#error')).toBeHidden()
})
