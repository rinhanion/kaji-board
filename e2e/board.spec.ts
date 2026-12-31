import type { Page } from '@playwright/test'
import { asHanako, expect, LONG_PRESS, PASSPHRASE, saved, test } from './helpers'

/** ボードの家事のカード */
const card = (page: Page, title: string) => page.locator('#list .card').filter({ hasText: title })

test('合言葉を入れて「私は○○」を選ぶと、ボードが出る', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('家族の合言葉').fill('ちがう合言葉')
  await page.getByRole('button', { name: 'はじめる' }).tap()
  await expect(page.getByRole('alert')).toHaveText('合言葉がちがいます')

  await page.getByLabel('家族の合言葉').fill(PASSPHRASE)
  await page.getByRole('button', { name: 'はじめる' }).tap()
  const who = page.locator('#me-dialog')
  await expect(who).toBeVisible()
  await who.getByRole('button', { name: 'はなこ' }).tap()

  await expect(who).toBeHidden()
  await expect(page.getByRole('heading', { name: '今日の家事' })).toBeVisible()
  await expect(page.locator('#me-btn')).toHaveText('はなこ')
  await expect(page.locator('#list .card')).toHaveCount(5)

  // 次に開いたときは、合言葉も名前も聞かれない
  await page.reload()
  await expect(page.locator('#me-btn')).toHaveText('はなこ')
  await expect(page.locator('#login')).toBeHidden()
  await expect(who).toBeHidden()
})

test('家事をタップすると完了になり、「元に戻す」で戻る', async ({ page }) => {
  await asHanako(page)
  await page.goto('/')
  const laundry = card(page, '洗濯')
  await expect(laundry).toHaveAttribute('aria-pressed', 'false')

  await saved(page, () => laundry.tap())
  await expect(page.locator('#toast-msg')).toHaveText('「洗濯」完了')
  await page.reload()
  await expect(laundry).toHaveAttribute('aria-pressed', 'true')
  await expect(laundry).toContainText('はなこ')

  // 完了のタップを「元に戻す」で取り消す(読み直すとトーストは消えるので、別の家事で)
  const trash = card(page, 'ゴミ出し')
  await saved(page, () => trash.tap())
  await expect(trash).toHaveAttribute('aria-pressed', 'true')
  await saved(page, () => page.getByRole('button', { name: '元に戻す' }).tap())
  await page.reload()
  await expect(trash).toHaveAttribute('aria-pressed', 'false')
})

test('長押しで「だれが やった?」が開き、ほかの人の名前で完了にできる', async ({ page }) => {
  await asHanako(page)
  await page.goto('/')
  const dishes = card(page, '食器洗い')
  await dishes.click(LONG_PRESS)
  const who = page.locator('#who-dialog')
  await expect(who).toBeVisible()
  // 指を離したときにクリックが届く端末でも、長押しだけでは完了にならない
  // (このブラウザでは届かないので、届いたことにして確かめる)
  await dishes.dispatchEvent('click')
  await expect(dishes).toHaveAttribute('aria-pressed', 'false')

  // はじめは自分が選ばれているので、外して たろう にする
  await who.getByRole('button', { name: 'はなこ' }).tap()
  await who.getByRole('button', { name: 'たろう' }).tap()
  await saved(page, () => who.getByRole('button', { name: 'これで完了' }).tap())
  await expect(page.locator('#toast-msg')).toHaveText('「食器洗い」をたろうが完了')

  await page.reload()
  await expect(dishes).toHaveAttribute('aria-pressed', 'true')
  await expect(dishes).toContainText('たろう')
  await expect(dishes).not.toContainText('はなこ')
})

test('買い物メモに書いて、買ったにできる', async ({ page }) => {
  await asHanako(page)
  await page.goto('/')
  await page.locator('#shop').tap()
  const memo = page.locator('#shop-dialog')
  await memo.getByLabel('品名').fill('ケチャップ')
  await saved(page, () => memo.getByRole('button', { name: '追加' }).tap())
  await memo.getByRole('button', { name: 'とじる' }).tap()
  await expect(page.locator('#shop-items')).toHaveText('ケチャップ')

  await page.reload()
  await expect(page.locator('#shop-items')).toHaveText('ケチャップ')
  await page.locator('#shop').tap()
  const box = memo.getByRole('button', { name: 'ケチャップを買った' })
  await saved(page, () => box.tap())

  await page.reload()
  await expect(page.locator('#shop-items')).not.toContainText('ケチャップ')
  await page.locator('#shop').tap()
  await expect(box).toHaveAttribute('aria-pressed', 'true')
  await expect(memo.locator('.shop-row')).toContainText('はなこ が買った')
})

test('＋から「今日だけのタスク」を足せる', async ({ page }) => {
  await asHanako(page)
  await page.goto('/')
  await page.locator('#fab').tap()
  await page.locator('#add-title').fill('布団を干す')
  await saved(page, () => page.locator('#add-title').press('Enter'))
  await page.reload()
  const item = page.locator('#list .item').filter({ hasText: '布団を干す' })
  await expect(item).toContainText('今日だけ')

  // ほかのテストのために消す
  const id = await item.getAttribute('data-id')
  expect((await page.request.delete(`/api/tasks/${id}`)).ok()).toBe(true)
})

test('過去の日を見ているときも、設定で毎日の家事を並べ替えられる', async ({ page }) => {
  await asHanako(page)
  await page.goto('/')
  // 記録の番号と家事の番号がずれる日まで戻る
  await page.locator('#prev-day').tap()
  await page.locator('#prev-day').tap()
  await expect(page.locator('#title')).toHaveText('2日前の家事')
  await expect(page.locator('#list .card')).not.toHaveCount(0)
  await page.locator('#edit-btn').tap()
  const names = page.locator('#edit-chores').getByRole('textbox', { name: '家事の名前' })
  const [first, second] = [await names.nth(0).inputValue(), await names.nth(1).inputValue()]
  await saved(page, () => page.locator('#edit-chores').getByRole('button', { name: '下へ' }).first().tap())
  await expect(names.nth(0)).toHaveValue(second)
  await expect(names.nth(1)).toHaveValue(first)
  // ほかのテストのために戻す
  await saved(page, () => page.locator('#edit-chores').getByRole('button', { name: '下へ' }).first().tap())
  await expect(names.nth(0)).toHaveValue(first)
})

test('設定を開いている間に、ほかの端末で家事が消えても、↑ を押した家事が動く', async ({ page }) => {
  await asHanako(page)
  const add = async (title: string) => {
    const res = await page.request.post('/api/tasks', { data: { title, kind: 'daily' } })
    const { tasks } = (await res.json()) as { tasks: { id: number; title: string }[] }
    return tasks.find((t) => t.title === title)?.id
  }
  const gone = await add('消える家事')
  const moved = await add('動かす家事')
  await page.goto('/')
  await expect(card(page, '動かす家事')).toBeVisible()
  await page.locator('#edit-btn').tap()

  // ほかの端末で消えて、ボードだけ新しくなる(20 秒ごとの読み直しの代わりに、つながった合図で読み直す)
  expect((await page.request.delete(`/api/tasks/${gone}`)).ok()).toBe(true)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(card(page, '消える家事')).toHaveCount(0)

  await saved(page, () => page.locator('#edit-chores').getByRole('button', { name: '上へ' }).last().tap())
  const names = page.locator('#edit-chores').getByRole('textbox', { name: '家事の名前' })
  await expect(names).toHaveCount(5 + 1)
  await expect(names.nth(4)).toHaveValue('動かす家事')

  // ほかのテストのために消す
  expect((await page.request.delete(`/api/tasks/${moved}`)).ok()).toBe(true)
})
