// @ts-check
'use strict'

// ありがとう通信の画面。サーバーの /api/letter を号ごとに読んで描く。
// 号の画面と「これまでの号」の画面を、URL の #list で切り替える
const LETTER_KEY = 'kaji_letter_seen' // ボードのお知らせを開いた・閉じた号の月(app.js と同じ)

/** @param {string} sel @returns {HTMLElement} */
const $ = (sel) => /** @type {HTMLElement} */ (document.querySelector(sel))
/**
 * 要素の種類をはっきりさせて取る
 * @template {Element} T
 * @param {string} sel
 * @param {{ new (): T, prototype: T }} _type
 * @returns {T}
 */
const $as = (sel, _type) => /** @type {T} */ (document.querySelector(sel))

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v == null) continue
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (k === 'class') el.className = v
    else if (k === 'style') el.style.cssText = v
    else el.setAttribute(k, v === true ? '' : v)
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c)
  return el
}

/**
 * サーバーから受け取る号(GET /api/letter の返り値)
 * @typedef {{ days: number[], rate: number }} WeekPick
 * @typedef {{
 *   month: string, today: string, firstMonth: string | null, current: boolean,
 *   from: string, to: string, unsettled: boolean, days: number, done: number, together: number,
 *   people: { name: string, color: number, count: number, chores: string[] }[],
 *   week: { best: WeekPick | null, worst: WeekPick | null } | null,
 *   rarest: { title: string, total: number, done: number } | null,
 *   thanks: number | null
 * }} Letter
 */

const WEEK = ['日', '月', '火', '水', '木', '金', '土']
function formatDate(iso) {
  const [y, m, d] = iso.split('-').map(Number)
  const w = new Date(Date.UTC(y, m - 1, d)).getUTCDay()
  return `${m}月${d}日(${WEEK[w]})`
}
// 月(YYYY-MM)を n か月ずらす(サーバーの shiftMonth と同じ)
function shiftMonth(ym, n) {
  const [y, m] = ym.split('-').map(Number)
  const i = y * 12 + (m - 1) + n
  return `${String(Math.floor(i / 12)).padStart(4, '0')}-${String((i % 12) + 1).padStart(2, '0')}`
}
const monthNum = (ym) => Number(ym.slice(5))
// 「土曜日・日曜日」
const weekNames = (days) => days.map((d) => `${WEEK[d]}曜日`).join('・')

// お知らせを「開いた」と覚える。今の値より新しい月のときだけ
function markSeen(month) {
  try {
    const seen = localStorage.getItem(LETTER_KEY)
    if (!seen || seen < month) localStorage.setItem(LETTER_KEY, month)
  } catch {}
}

/** @type {Letter | null} 描いている号。読み込むまでは null */
let letter = null
let seq = 0 // 号を続けて切り替えたとき、古い結果で上書きしないため
let fromIssue = false // 号の画面の「これまでの号を見る」から一覧を開いたか(戻るで号に戻せる)

// URL の ?month=。無い・空なら undefined(サーバーが前の月を選ぶ)
function urlMonth() {
  return new URLSearchParams(location.search).get('month') || undefined
}

// ‹ › を押せるか。見られるのは、記録のある最初の月(無ければ今月)から今月まで
function updateNav(month, today, firstMonth) {
  const thisMonth = today.slice(0, 7)
  $as('#prev-issue', HTMLButtonElement).disabled = month <= (firstMonth ?? thisMonth)
  $as('#next-issue', HTMLButtonElement).disabled = month >= thisMonth
}

// 号を切り替える。戻るボタンの履歴は積まない(一覧から選んだときは、#list も外す)
function goMonth(month) {
  history.replaceState(null, '', `/letter.html?month=${month}`)
  fromIssue = false
  // 読み終わる前に続けて押しても、範囲の外へ出ないよう先に決める
  if (letter) updateNav(month, letter.today, letter.firstMonth)
  showView()
  load()
}

async function load() {
  const my = ++seq
  const month = urlMonth()
  $('#loading').hidden = false
  $('#error').hidden = true
  try {
    const res = await fetch(`/api/letter${month ? `?month=${encodeURIComponent(month)}` : ''}`, {
      credentials: 'same-origin',
    })
    // 合言葉が無いときは、ボードの画面で入れてもらう
    if (res.status === 401) return location.replace('/')
    // 古い URL などで見られない号は、開き直す(サーバーが前の月を選ぶ)
    if (res.status === 400 && month) return location.replace('/letter.html')
    const data = await res.json()
    if (!res.ok) throw new Error(data.error || `通信エラー (${res.status})`)
    if (my !== seq) return
    // 再読み込みしても同じ号のままにする
    if (!month) history.replaceState(null, '', `/letter.html?month=${data.month}${location.hash}`)
    letter = data
    render(data)
  } catch (e) {
    if (my !== seq) return
    $('#error').textContent = e instanceof TypeError ? '通信できません' : e.message
    $('#error').hidden = false
  } finally {
    if (my === seq) $('#loading').hidden = true
  }
}

/** @param {Letter} data */
function render(data) {
  const thisMonth = data.today.slice(0, 7)
  // 前の月の号を開いたら、ボードのお知らせはもう出さない(どの入口から開いても同じ)
  if (data.month === shiftMonth(thisMonth, -1)) markSeen(data.month)

  const [y] = data.month.split('-')
  $('#issue-month').textContent = `${y}年 ${monthNum(data.month)}月号${data.current ? '(途中)' : ''}`
  updateNav(data.month, data.today, data.firstMonth)

  const empty = data.days === 0
  $('#span').textContent = empty ? '' : `${formatDate(data.from)}〜${formatDate(data.to)}`
  $('#unsettled').hidden = !(data.unsettled && !empty)
  $('#empty').hidden = !empty
  $('#content').hidden = empty
  renderList(data)
  if (empty) return

  const none = data.done === 0
  const m = monthNum(data.month)
  $('#lead').hidden = none
  $('#lead').textContent = data.current
    ? `${m}月も、ここまでみんなで回せています。ありがとう!`
    : `${m}月も、家のことをみんなで回せました。ありがとう!`
  // 完了 0 件の月は、ひとことだけ出し、ほかの節は出さない
  $('#tiles').hidden = none
  $('#no-done').hidden = !none
  $('#done').textContent = String(data.done)
  $('#done-sub').textContent = `${data.days}日の記録から`
  // 一緒にやった家事が 0 件の月は、右のタイルを出さない(記録の無い時期も 0 と書かない)
  $('#together-tile').hidden = data.together === 0
  $('#together').textContent = String(data.together)
  $('#tiles').classList.toggle('lt-one', data.together === 0)

  renderPeople(data, none)
  renderGood(data, none)
  renderNext(data, none)
}

// ---------- 一人ずつのありがとう ----------

// 家族の並び順。回数で並べ替えず、カードの見た目も回数で変えない(色だけその人の色)
function renderPeople(data, none) {
  $('#people-sec').hidden = none || data.people.length === 0
  $('#people').replaceChildren(
    ...data.people.map((p) =>
      h(
        'article',
        { class: 'lt-card', style: `--c: var(--who-${p.color || 0})` },
        h(
          'div',
          { class: 'lt-card-head' },
          h('p', { class: 'lt-card-name' }, p.name),
          h('p', { class: 'lt-card-num' }, String(p.count), h('small', {}, '回')),
        ),
        p.chores.length ? h('p', { class: 'lt-card-sub' }, 'よくやってくれた家事') : null,
        p.chores.length
          ? h(
              'ul',
              { class: 'lt-tags' },
              p.chores.map((c) => h('li', {}, c)),
            )
          : null,
      ),
    ),
  )
}

// ---------- うまくいっていること・挑戦したいこと ----------

const point = (title, sub) => h('li', {}, h('b', {}, title), h('span', {}, sub))

function renderGood(data, none) {
  const best = data.week?.best
  $('#good-sec').hidden = none || !best
  $('#good').replaceChildren(
    ...(best ? [point(`${weekNames(best.days)}は ${best.rate}% 終わりました`, 'ボードの家事が多く終わった曜日')] : []),
  )
}

// 人ではなく、曜日・家事・家族全体に向けて呼びかける(人の名前は出さない)
function renderNext(data, none) {
  $('#next-sec').hidden = none
  const items = []
  const worst = data.week?.worst
  if (worst) {
    const days = weekNames(worst.days)
    items.push(point(`${days}を、もう少しラクに`, `${days}は ${worst.rate}%。みんなで声をかけ合ってみませんか`))
  }
  if (data.rarest) {
    const r = data.rarest
    items.push(point(r.title, `ボードにあった ${r.total}日のうち ${r.done}日。来月は、気づいた人がやってみませんか`))
  }
  // ありがとうの記録が無い時期の号(null)は、行ごと出さない
  if (data.thanks)
    items.push(point(`ありがとう ${data.thanks}回`, '家族みんなで送りました。来月も、たくさん送り合いましょう'))
  else if (data.thanks === 0)
    items.push(point('ありがとうボタン', '使ってみませんか。やってくれた人のポイントにもなります'))
  $('#next').replaceChildren(...(items.length ? items : [h('li', {}, 'この月は、言うことなしです')]))
}

// ---------- これまでの号 ----------

// 今月から、記録のある最初の月(無ければ今月だけ)まで、新しい順。記録の無い月も並べる
function renderList(data) {
  const thisMonth = data.today.slice(0, 7)
  const oldest = data.firstMonth && data.firstMonth < thisMonth ? data.firstMonth : thisMonth
  /** @type {Map<string, string[]>} */
  const years = new Map()
  for (let m = thisMonth; m >= oldest; m = shiftMonth(m, -1)) {
    const y = m.slice(0, 4)
    years.set(y, [...(years.get(y) ?? []), m])
  }
  $('#backnumbers').replaceChildren(
    ...[...years].flatMap(([y, months]) => [
      h('p', { class: 'lt-year' }, `${Number(y)}年`),
      h(
        'ul',
        { class: 'lt-backnumbers' },
        months.map((m) =>
          h(
            'li',
            {},
            h(
              'button',
              { type: 'button', 'aria-current': m === data.month ? 'true' : null, onclick: () => goMonth(m) },
              `${monthNum(m)}月号`,
              m === thisMonth ? h('span', {}, '途中') : null,
            ),
          ),
        ),
      ),
    ]),
  )
}

// URL の #list で、号の画面と一覧の画面を切り替える
function showView() {
  const list = location.hash === '#list'
  $('#list-view').hidden = !list
  $('#issue-view').hidden = list
  window.scrollTo(0, 0)
}

$as('#prev-issue', HTMLButtonElement).addEventListener('click', () => {
  if (letter) goMonth(shiftMonth(urlMonth() ?? letter.month, -1))
})
$as('#next-issue', HTMLButtonElement).addEventListener('click', () => {
  if (letter) goMonth(shiftMonth(urlMonth() ?? letter.month, 1))
})
$('#list-btn').addEventListener('click', () => {
  fromIssue = true
  location.hash = 'list' // スマホの戻るで号に戻れるよう、履歴を 1 つ積む
})
$('#list-back').addEventListener('click', (e) => {
  e.preventDefault()
  if (fromIssue) history.back()
  else location.hash = '' // #list で直接開いたとき
})
window.addEventListener('hashchange', () => {
  if (location.hash !== '#list') fromIssue = false
  showView()
})
// ブラウザの戻る・進むで URL が変わったら、画面と号を URL に合わせる
// (一覧から別の号を選んだあとに戻ると、hash は空のまま ?month= だけが変わる)
window.addEventListener('popstate', () => {
  if (location.hash !== '#list') fromIssue = false
  showView()
  const month = urlMonth()
  if (month && letter && month !== letter.month) load()
})

showView()
load()
