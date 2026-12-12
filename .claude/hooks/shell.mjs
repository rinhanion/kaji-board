// Bash のコマンド文を、1 つずつのコマンドに分ける。依存なし
// うっかりを止めるためのもので、シェルの書き方をすべて読めるわけではない(変数や eval の中は見ない)
import path from 'node:path'

// 'a && b > f' → [{ args: ['a'], writes: [] }, { args: ['b'], writes: ['f'] }]
// 引用符の中は 1 つの引数のまま残すので、文章の中に書いたコマンドは拾わない
export function parseCommands(command) {
  // ヒアドキュメントの中身は除く(同じ行の続きは残す)
  const s = command.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n(?:[\s\S]*?\n)?\t*\2(?=\n|$)/g, '$3')
  const commands = []
  let args = []
  let writes = []
  let word = null // 読んでいる途中の語(null なら語の外)
  let redirect = false // 次の語が書き込み先か

  const endWord = () => {
    if (word === null) return
    if (redirect) writes.push(word)
    else args.push(word)
    word = null
    redirect = false
  }
  const endCommand = () => {
    endWord()
    if (args.length || writes.length) commands.push({ args: stripPrefix(args), writes })
    args = []
    writes = []
    redirect = false
  }

  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '\\') {
      i++
      if (s[i] !== '\n') word = (word ?? '') + (s[i] ?? '')
    } else if (c === "'") {
      const end = s.indexOf("'", i + 1)
      word = (word ?? '') + s.slice(i + 1, end < 0 ? undefined : end)
      i = end < 0 ? s.length : end
    } else if (c === '"') {
      word ??= ''
      for (i++; i < s.length && s[i] !== '"'; i++) {
        if (s[i] === '\\' && /["\\$`]/.test(s[i + 1] ?? '')) i++
        word += s[i]
      }
    } else if (c === '#' && word === null) {
      while (i + 1 < s.length && s[i + 1] !== '\n') i++
    } else if (c === '>') {
      if (word !== null && /^\d$/.test(word)) word = null // 2> の 2
      endWord()
      while (s[i + 1] === '>' || s[i + 1] === '|') i++
      if (s[i + 1] === '&') i++ // 2>&1 の 1 は、ファイル名として残っても困らない
      redirect = true
    } else if (c === '&' && s[i + 1] === '>') {
      endWord() // &> は次の > で読む
    } else if (/[;&|\n()`]/.test(c)) {
      endCommand()
    } else if (/[\s<]/.test(c)) {
      endWord()
    } else {
      word = (word ?? '') + c
    }
  }
  endCommand()

  // bash -c '...' は、中のコマンドも見る
  return commands.flatMap((cmd) => {
    const i = cmd.args.findIndex((a) => /^-[a-z]*c$/.test(a))
    const inner = /^(ba|z)?sh$/.test(path.basename(cmd.args[0] ?? '')) && i > 0 ? cmd.args[i + 1] : null
    return inner ? [cmd, ...parseCommands(inner)] : [cmd]
  })
}

// 先頭の `CI=1`、`sudo`、`if` などを外して、コマンドの名前を先頭にする
function stripPrefix(args) {
  const i = args.findIndex(
    (a) => !/^(\w+=.*|sudo|env|command|exec|time|nohup|if|then|else|elif|while|do|[!{])$/s.test(a),
  )
  return i < 0 ? [] : args.slice(i)
}

// コマンドの名前と、その引数。npx などで呼ぶものは、呼ばれる側を返す
export function programOf({ args }) {
  let rest = args
  if (/^(npx|bunx)$/.test(rest[0])) rest = rest.slice(1)
  else if (/^(npm|pnpm|yarn)$/.test(rest[0]) && rest[1] === 'exec') rest = rest.slice(2)
  if (rest !== args) while (rest[0]?.startsWith('-')) rest = rest.slice(1)
  return { name: path.basename(rest[0] ?? '').replace(/@.*$/, ''), args: rest.slice(1) }
}
