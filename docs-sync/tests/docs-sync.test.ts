import { describe, expect, mock, test } from 'claude-code/testing'
import type { ModelApiError, On } from 'claude-code'
import { abortReason, ghRepoFlag, langOf, hostOf, joinDir, parseJson, parsePrCreate, parsePush, repoOf, splitCommand } from '../hooks/register.ts'

// 区切りごとの単語だけを取り出す(置換の中は含めない)
const wordsOf = (command: string) => splitCommand(command).map(s => s.words)

// 実時間で待つ(型定義に DOM・Node の lib を入れていないので、globalThis から取る)
const timer = (globalThis as unknown as { setTimeout: (fn: () => void, ms?: number) => unknown }).setTimeout

const ROOT = '/repo'
const HEAD = 'abc123'
const FEATURE_HEAD = 'f00d42'
const SESSION_MODEL = 'claude-opus-5-5'

// outputTokens は、出力したトークン数(省略時は 0)。elapsed は、呼び出しにかかる時間(ミリ秒、省略時は 0)で、その分だけ時計を進めてから返す
type Model = (
  prompt: string,
) => ({ text: string } | { reason: 'empty-reply' | 'aborted' } | { reason: 'api-error'; error: ModelApiError; status: number | null }) & {
  outputTokens?: number
  elapsed?: number
  // この呼び出しが返るまでの実時間(ミリ秒)。省略すると modelDelayMs
  delayMs?: number
}
// PR の head のリポジトリは、owner を省略すると o/r。PR を出した先のリポジトリは o/r
type Pr = { number: number; state: string; baseRefName: string; headRefName: string; owner?: string }
// fork の構成。origin が自分の fork(me/r)、upstream が元のリポジトリ(o/r)
const FORK_REMOTES = { origin: 'git@github.com:me/r.git', upstream: 'https://github.com/o/r.git' }
const OPEN_PR: Pr = { number: 5, state: 'OPEN', baseRefName: 'main', headRefName: 'fix/foo' }
// git と gh は、設定からプログラムを起動しうるもの(fsmonitor・外部 diff・textconv)を止めて実行する。
// fsmonitor は GIT_CONFIG_* の環境変数で、外部 diff・textconv は diff・show の引数で止める
const SUBCOMMAND_OFF: Record<string, string[]> = { diff: ['--no-ext-diff', '--no-textconv'], show: ['--no-textconv'] }
// GIT_CONFIG_* の環境変数で上書きした設定の値
function configOf(env: Record<string, string> | undefined, key: string): string | undefined {
  const count = Number(env?.['GIT_CONFIG_COUNT'] ?? 0)
  for (let i = 0; i < count; i++) if (env?.[`GIT_CONFIG_KEY_${i}`] === key) return env[`GIT_CONFIG_VALUE_${i}`]
  return undefined
}

// git・gh と model を差し替え、Bash の実行は「走った」ことだけを記録する。
// 今のブランチは fix/foo(upstream は origin/fix/foo)。remote は、remotes を省略すると origin(o/r)と fork(me/r)。
// prs は GitHub にある PR で、gh pr list --state open は開いているものだけを返す。
// gh repo view は、-R の指定がなければ o/r を返す(既定のブランチは defaultBranch、省略すると main)。ghRepoFails なら失敗する。
// unfetched なら upstream/main はまだ fetch していない。partial は partial clone の remote の名前
// files はファイルごとの差分(差分全体はそれをつなげたもの)。binary はバイナリ、generated は linguist-generated のファイル。
// truncated なら、差分全体の出力が 4 MiB を超えて切れる。unreadable はファイルごとの差分を取れないファイル
// deleted は削除したファイルで、--irreversible-delete の差分ではヘッダーだけになる。leanFails なら、その差分全体を取れない
// remoteHeads は <remote>/HEAD が指すブランチ(省略すると origin だけ main)、refs はほかに解決できる ref とそのコミット
// git は SUBCOMMAND_OFF を外して calls.git に記録する(GIT_NO_LAZY_FETCH 付きなら calls.noLazy にも)。
// fsmonitor・外部 diff・textconv を止めていない git と gh は失敗させ、calls.unsafe に記録する。
// root は Claude Code を起動した場所(省略すると cwd と同じ)。cwd は、それまでの cd で動いたセッションの cwd
// calls.cwds は、起動した場所以外で git rev-parse --show-toplevel を実行した場所
function world(
  on: On,
  opts: {
    cwd?: string
    root?: string
    diff?: string
    docs?: Record<string, string>
    prs?: Pr[]
    remotes?: Record<string, string>
    defaultBranch?: string
    ghRepoFails?: boolean
    unfetched?: boolean
    partial?: string
    files?: Record<string, string>
    binary?: string[]
    generated?: string[]
    truncated?: boolean
    unreadable?: string[]
    deleted?: string[]
    leanFails?: boolean
    remoteHeads?: Record<string, string>
    refs?: Record<string, string>
    // モデルの出力の上限。これを超える maxTokens の呼び出しは拒否する
    outputLimit?: number
    // 拒否するまでにかかる時間(ミリ秒)。その分だけ時計を進めてから拒否する
    refusedElapsed?: number
    // true なら時計を差し替えず、$.clock.now() を失敗させる
    clockFails?: boolean
    // settings の language(省略すると未設定)
    language?: string
    // 最初のこの回数の Bash の実行を、権限の確認でユーザーが拒否したものとして deny で返す
    deniedRuns?: number
    // モデルの呼び出しが返るまでの実時間(ミリ秒)。同時に呼んでいる数を calls.maxInFlight に記録するために使う
    modelDelayMs?: number
    // base との分岐点(git merge-base の結果、省略すると base000)
    mergeBase?: string
    // fix/foo が追跡しているブランチ(省略すると fix/foo)
    upstream?: string
    model: Model
  },
) {
  const remotes = opts.remotes ?? { origin: 'git@github.com:o/r.git', fork: 'https://github.com/me/r.git' }
  const docs = opts.docs ?? { 'README.md': '# Tool\n\nRun `tool --fast`.\n' }
  const calls = { model: 0, inFlight: 0, maxInFlight: 0, models: [] as string[], maxTokens: [] as number[], systems: [] as string[], ran: [] as string[], git: [] as string[], gh: [] as string[], cwds: [] as string[], unsafe: [] as string[], noLazy: [] as string[] }
  const remoteHeads = opts.remoteHeads ?? { origin: 'main' }
  // ファイル 1 つの差分。lean(--irreversible-delete)なら、削除したファイルはヘッダーだけになる
  const fileDiff = (f: string, lean: boolean) =>
    lean && opts.deleted?.includes(f) === true ? `diff --git a/${f} b/${f}\ndeleted file mode 100644\n` : (opts.files?.[f] ?? '')

  mock.store(on)
  const clock = opts.clockFails ? undefined : mock.clock(on)
  on('session.cwd', async () => ({ value: opts.cwd ?? ROOT }))
  on('session.root', async () => ({ value: opts.root ?? opts.cwd ?? ROOT }))
  on('session.model', async () => ({ value: SESSION_MODEL }))
  on('settings.read', async () => ({ value: opts.language === undefined ? {} : { language: opts.language } }))

  on('process.run', async ($, e) => {
    const [cmd, ...args] = e.argv
    const ok = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    const fail = { value: { exitCode: 1, stdout: '', stderr: 'no', isStdoutTruncated: false, isStderrTruncated: false } }
    const hardened = configOf(e.init?.env, 'core.fsmonitor') === 'false'
    if (cmd === 'gh') {
      if (!hardened) {
        calls.unsafe.push(e.argv.join(' '))
        return fail
      }
      calls.gh.push(args.join(' '))
      if (args[0] === 'repo' && args[1] === 'view') {
        if (opts.ghRepoFails === true) return fail
        const repo = args[2]!.startsWith('--') ? 'o/r' : args[2]!
        return ok(JSON.stringify({ nameWithOwner: repo, defaultBranchRef: { name: opts.defaultBranch ?? 'main' } }))
      }
      if (args[0] !== 'pr' || args[1] !== 'list') return fail
      const open = (opts.prs ?? []).filter(pr => pr.state === 'OPEN').map(pr => ({
        number: pr.number,
        url: `https://github.com/o/r/pull/${pr.number}`,
        baseRefName: pr.baseRefName,
        headRefName: pr.headRefName,
        headRepository: { name: 'r' },
        headRepositoryOwner: { login: pr.owner ?? 'o' },
      }))
      return ok(JSON.stringify(open))
    }
    if (cmd !== 'git') return fail
    const off = SUBCOMMAND_OFF[args[0]!] ?? []
    if (!hardened || off.some(a => !args.includes(a))) {
      calls.unsafe.push(e.argv.join(' '))
      return fail
    }
    const plain = args.filter(a => !off.includes(a))
    const sub = plain.join(' ')
    calls.git.push(sub)
    if (e.init?.env?.['GIT_NO_LAZY_FETCH'] === '1') calls.noLazy.push(sub)
    if (sub === 'rev-parse --show-toplevel') {
      if (e.init?.cwd !== (opts.root ?? opts.cwd ?? ROOT)) calls.cwds.push(e.init?.cwd ?? '')
      // 展開されていない変数を含む場所は、リポジトリとして見つからない
      if (e.init?.cwd?.includes('$') === true) return fail
      return ok(`${e.init?.cwd?.endsWith('/other') ? '/other' : ROOT}\n`)
    }
    if (sub === 'rev-parse HEAD') return ok(`${HEAD}\n`)
    if (sub === 'symbolic-ref --short --quiet HEAD') return ok('fix/foo\n')
    if (sub === 'config branch.fix/foo.remote') return ok('origin\n')
    if (sub === 'config branch.fix/foo.merge') return ok(`refs/heads/${opts.upstream ?? 'fix/foo'}\n`)
    if (/^merge-base \S+ \w+$/.test(sub)) return ok(`${opts.mergeBase ?? 'base000'}\n`)
    // partial clone の remote は、fetch の行末に [blob:none] が付く
    if (sub === 'remote') return ok(Object.keys(remotes).map(n => `${n}\n`).join(''))
    if (sub === 'remote -v') {
      return ok(Object.entries(remotes).map(([n, u]) => `${n}\t${u} (fetch)${opts.partial === n ? ' [blob:none]' : ''}\n${n}\t${u} (push)\n`).join(''))
    }
    const url = /^remote get-url --push (\S+)$/.exec(sub)
    if (url !== null) return url[1]! in remotes ? ok(`${remotes[url[1]!]}\n`) : fail
    if (sub === 'rev-parse --verify --quiet HEAD^{commit}') return ok(`${HEAD}\n`)
    if (sub === 'rev-parse --verify --quiet fix/foo^{commit}') return ok(`${HEAD}\n`)
    const remoteHead = /^symbolic-ref --short refs\/remotes\/(\S+)\/HEAD$/.exec(sub)
    if (remoteHead !== null) {
      const r = remoteHead[1]!
      return r in remotes && r in remoteHeads ? ok(`${r}/${remoteHeads[r]}\n`) : fail
    }
    if (sub === 'rev-parse --verify --quiet origin/main^{commit}') return ok('deadbeef\n')
    if (sub === 'rev-parse --verify --quiet upstream/main^{commit}' && 'upstream' in remotes && opts.unfetched !== true) return ok('cafe00\n')
    if (sub === 'rev-parse --verify --quiet origin/feature/x^{commit}') return ok(`${FEATURE_HEAD}\n`)
    const ref = /^rev-parse --verify --quiet (\S+)\^\{commit\}$/.exec(sub)
    if (ref !== null && opts.refs?.[ref[1]!] !== undefined) return ok(`${opts.refs[ref[1]!]}\n`)
    if (sub.startsWith('rev-parse --verify --quiet')) return fail
    const whole = /^diff --no-color (--irreversible-delete )?\S+\.\.\.\w+$/.exec(sub)
    if (whole !== null) {
      if (opts.truncated === true) return { value: { ...ok('+ cut').value, isStdoutTruncated: true } }
      const lean = whole[1] !== undefined
      if (lean && opts.leanFails === true) return fail
      if (opts.files !== undefined) return ok(Object.keys(opts.files).map(f => fileDiff(f, lean)).join(''))
      return ok(opts.diff ?? '+ renamed --fast to --quick\n')
    }
    if (/^diff --numstat -z (--no-renames )?\S+$/.test(sub)) {
      return ok(Object.keys(opts.files ?? {}).map(f => `${opts.binary?.includes(f) === true ? '-\t-' : '1\t0'}\t${f}\0`).join(''))
    }
    const one = /^diff --no-color --irreversible-delete --no-renames \S+ -- :\(literal\)(.+)$/.exec(sub)
    if (one !== null) return opts.unreadable?.includes(one[1]!) === true ? fail : ok(fileDiff(one[1]!, true))
    if (plain[0] === 'check-attr') {
      const paths = (e.init?.stdin ?? '').split('\0').filter(f => f !== '')
      const generated = (f: string) => (opts.generated?.includes(f) === true ? 'set' : 'unspecified')
      return ok(paths.flatMap(f => [f, 'linguist-generated', generated(f), f, 'linguist-vendored', 'unspecified']).join('\0') + '\0')
    }
    if (/^diff --name-only \S+\.\.\.\w+$/.test(sub)) return ok('src/cli.ts\n')
    if (/^diff --name-only --diff-filter=D \S+\.\.\.\w+$/.test(sub)) return ok((opts.deleted ?? []).map(f => `${f}\n`).join(''))
    if (sub.startsWith('ls-tree -r --name-only')) return ok([...Object.keys(docs), 'src/cli.ts'].join('\n') + '\n')
    if (plain[0] === 'show') {
      const path = plain[1]!.replace(/^\w+:/, '')
      return path in docs ? ok(docs[path]!) : fail
    }
    return fail
  })

  on('model.complete', async ($, e) => {
    calls.maxTokens.push(e.maxTokens ?? 0)
    calls.systems.push(e.system ?? '')
    if (opts.outputLimit !== undefined && (e.maxTokens ?? 0) > opts.outputLimit) {
      if (opts.refusedElapsed !== undefined) await clock?.set(clock.now() + opts.refusedElapsed)
      throw new Error(`maxTokens is over the limit of ${opts.outputLimit}`)
    }
    calls.model += 1
    calls.models.push(e.model)
    calls.inFlight += 1
    calls.maxInFlight = Math.max(calls.maxInFlight, calls.inFlight)
    const r = opts.model(e.prompt)
    const delay = r.delayMs ?? opts.modelDelayMs
    if (delay !== undefined) await new Promise<void>(resolve => timer(resolve, delay))
    calls.inFlight -= 1
    if (r.elapsed !== undefined) await clock?.set(clock.now() + r.elapsed)
    const output = r.outputTokens ?? 0
    const usage = { input_tokens: 0, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    if ('text' in r) return { value: { isAnswered: true, text: r.text, usage } }
    if (r.reason === 'api-error') return { value: { isAnswered: false, reason: r.reason, error: r.error, status: r.status, usage } }
    return { value: { isAnswered: false, reason: r.reason, usage } }
  })

  let denied = 0
  on('tool.call', { tool: 'Bash' }, async ($, e) => {
    if (denied < (opts.deniedRuns ?? 0)) {
      denied += 1
      return { deny: 'The user denied this command' }
    }
    calls.ran.push(e.command)
    return { result: { stdout: 'ran', stderr: '' } }
  })

  return calls
}

const OK: Model = () => ({ text: '{"status":"ok"}' })
const DRIFT: Model = () => ({
  text: '```json\n{"status":"drift","findings":[{"doc":"README.md","issue":"says --fast but the CLI now takes --quick","fix":"rename --fast to --quick"}]}\n```',
})

describe('docs-sync', () => {
  test('passes commands other than gh pr create without checking', async ($, on) => {
    const calls = world(on, { model: OK })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr view' })
    expect(r.deny).toBe(undefined)
    expect(calls.ran).toEqual(['gh pr view'])
    expect(calls.model).toBe(0)
  })

  test('ignores gh pr create inside quotes, such as a review comment body', async ($, on) => {
    const calls = world(on, { model: DRIFT })
    const command = 'gh api repos/o/r/pulls/5/reviews -f body="docs-sync blocks gh pr create --base main"'
    await $.tool.call({ tool: 'Bash', command })
    expect(calls.ran).toEqual([command])
    expect(calls.git).toEqual([])
  })

  test('ignores gh pr create inside a heredoc, such as a commit message', async ($, on) => {
    const calls = world(on, { model: DRIFT })
    const command = "git commit -F - <<'EOF'\nfix: handle\ngh pr create --base main\nEOF"
    await $.tool.call({ tool: 'Bash', command })
    expect(calls.ran).toEqual([command])
    expect(calls.git).toEqual([])
  })

  test('does not check gh pr create --help', async ($, on) => {
    const calls = world(on, { model: DRIFT })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --help' })
    expect(calls.ran.length).toBe(1)
    expect(calls.git).toEqual([])
  })

  test('lets gh pr create run when the docs match, and remembers the commit', async ($, on) => {
    const calls = world(on, { model: OK })
    await $.tool.call({ tool: 'Bash', command: 'git push && gh pr create --fill' })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran.length).toBe(2)
    expect(calls.model).toBe(1)
    expect(calls.models).toEqual([SESSION_MODEL])
  })

  test('tells Claude that the check ran and found no mismatch', async ($, on) => {
    world(on, { model: OK })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(r.deny).toBe(undefined)
    expect(r.context?.length).toBe(1)
    expect(r.context?.[0]).toContain('docs-sync: the documentation check ran')
    expect(r.context?.[0]).toContain('against 1 of 1 documents and found no mismatch')
  })

  test('tells Claude when the commit already passed and was not checked again', async ($, on) => {
    world(on, { model: OK })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(r.context?.[0]).toContain(`commit ${HEAD} already passed the check against origin/main`)
  })

  test('does not add a note to commands other than gh pr create', async ($, on) => {
    world(on, { model: OK })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr view' })
    expect(r.context).toBe(undefined)
  })

  test('blocks gh pr create with the findings when the docs drift', async ($, on) => {
    const calls = world(on, { model: DRIFT })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(r.deny).toContain('README.md: says --fast but the CLI now takes --quick')
    expect(r.deny).toContain('ask the user which one to change')
    expect(calls.ran).toEqual([])
  })

  test('checks again after a blocked attempt', async ($, on) => {
    const calls = world(on, { model: DRIFT })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.model).toBe(2)
  })

  test('does not take -B of another command as the base branch', async ($, on) => {
    const calls = world(on, { model: DRIFT })
    const r = await $.tool.call({ tool: 'Bash', command: 'git diff -B --stat && git push -u origin fix/foo && gh pr create --fill' })
    expect(r.deny).toContain('README.md')
    expect(calls.git).toContain(`diff --no-color origin/main...${HEAD}`)
  })

  test('checks the repository that a cd in the command moves to', async ($, on) => {
    const calls = world(on, { model: OK })
    await $.tool.call({ tool: 'Bash', command: 'cd ../other && gh pr create --fill' })
    expect(calls.cwds).toEqual([`${ROOT}/../other`])
  })

  test('treats a Windows drive path after cd as absolute', async ($, on) => {
    const calls = world(on, { cwd: 'D:\\works\\hogehoge', model: OK })
    await $.tool.call({ tool: 'Bash', command: 'cd D:/works/hogehoge && gh pr create --base main --fill' })
    expect(calls.cwds).toEqual(['D:/works/hogehoge'])
    expect(calls.ran).toHaveLength(1)
  })

  test('follows a chain of cd on Windows, decided by the session cwd', async ($, on) => {
    const calls = world(on, { cwd: 'D:\\works\\a', model: OK })
    await $.tool.call({ tool: 'Bash', command: 'cd /usr/local && cd D:/repo && cd sub && gh pr create --fill' })
    expect(calls.cwds).toEqual(['D:/repo/sub'])
  })

  test('turns a Git Bash /d/... path after cd into a drive path', async ($, on) => {
    const calls = world(on, { cwd: 'C:\\Users\\me', model: OK })
    await $.tool.call({ tool: 'Bash', command: 'cd /d/works/repo && gh pr create --fill' })
    expect(calls.cwds).toEqual(['D:/works/repo'])
  })

  test('resolves cd ~ on Windows with HOME', async ($, on) => {
    const calls = world(on, { cwd: 'D:\\works\\a', model: OK })
    mock.env(on, { HOME: 'C:\\Users\\me' })
    await $.tool.call({ tool: 'Bash', command: 'cd ~/repo && gh pr create --fill' })
    expect(calls.cwds).toEqual(['C:/Users/me/repo'])
  })

  test('takes the base from the remote of the repository the PR goes to, such as upstream in a fork', async ($, on) => {
    const calls = world(on, { remotes: FORK_REMOTES, model: OK })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.git).toContain(`diff --no-color upstream/main...${HEAD}`)
  })

  test('passes -R to gh repo view to find the repository the PR goes to', async ($, on) => {
    const calls = world(on, { remotes: FORK_REMOTES, model: OK })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create -R o/r --base main --fill' })
    expect(calls.gh).toEqual(['repo view o/r --json nameWithOwner,defaultBranchRef'])
    expect(calls.git).toContain(`diff --no-color upstream/main...${HEAD}`)
  })

  test('uses origin when -R points to the repository origin points to', async ($, on) => {
    const calls = world(on, { remotes: FORK_REMOTES, model: OK })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create -R me/r --fill' })
    expect(calls.gh).toEqual(['repo view me/r --json nameWithOwner,defaultBranchRef'])
    expect(calls.git).toContain(`diff --no-color origin/main...${HEAD}`)
  })

  test('passes -R that points to github.com to gh repo view as github.com/OWNER/REPO', async ($, on) => {
    const calls = world(on, { remotes: FORK_REMOTES, model: OK })
    for (const repo of ['https://github.com/o/r/', 'http://github.com/o/r', 'git@github.com:o/r.git', 'ssh://git@github.com/o/r']) {
      await $.tool.call({ tool: 'Bash', command: `gh pr create -R ${repo} --fill` })
    }
    expect(calls.gh).toEqual(Array(4).fill('repo view github.com/o/r --json nameWithOwner,defaultBranchRef'))
  })

  test('does not pass -R with another host to gh, and uses the remote on that host and its default branch', async ($, on) => {
    const remotes = { ...FORK_REMOTES, ghe: 'git@ghe.example:o/r.git' }
    const calls = world(on, { remotes, remoteHeads: { origin: 'main', ghe: 'develop' }, refs: { 'ghe/develop': 'beef01' }, model: OK })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create -R ghe.example/o/r --fill' })
    expect(calls.gh).toEqual([])
    expect(calls.ran).toEqual(['gh pr create -R ghe.example/o/r --fill'])
    expect(calls.git).toContain(`diff --no-color ghe/develop...${HEAD}`)
  })

  test('uses --base with -R on another host, without reading the default branch of the remote', async ($, on) => {
    const remotes = { ...FORK_REMOTES, ghe: 'https://ghe.example/o/r.git' }
    const calls = world(on, { remotes, refs: { 'ghe/release': 'beef02' }, model: OK })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create -R https://ghe.example/o/r --base release --fill' })
    expect(calls.gh).toEqual([])
    expect(calls.git).toContain(`diff --no-color ghe/release...${HEAD}`)
  })

  test('does not match -R on another host with a remote on github.com that has the same owner/name', async ($, on) => {
    const calls = world(on, { remotes: FORK_REMOTES, model: OK })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create -R other.example/o/r --fill' })
    expect(calls.ran).toEqual([])
    expect(calls.gh).toEqual([])
    expect(calls.git.some(c => c.startsWith('diff '))).toBe(false)
    expect(r.deny).toContain('no remote points to the repository given with -R (other.example/o/r)')
  })

  test('does not guess the base when the remote for -R on another host has no default branch', async ($, on) => {
    const remotes = { ...FORK_REMOTES, ghe: 'git@ghe.example:o/r.git' }
    const calls = world(on, { remotes, model: OK })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create -R ghe.example/o/r --fill' })
    expect(calls.ran).toEqual([])
    expect(calls.git.some(c => c.startsWith('diff '))).toBe(false)
    expect(r.deny).toContain('ghe/HEAD is not set')
    expect(r.deny).toContain('git remote set-head ghe --auto')
  })

  test('fetches missing objects of a partial clone only in the repository of the session', async ($, on) => {
    const calls = world(on, { model: OK })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.noLazy.filter(c => c.startsWith('diff ') || c.startsWith('show '))).toEqual([])
    await $.tool.call({ tool: 'Bash', command: 'cd ../other && gh pr create --fill' })
    expect(calls.noLazy).toContain(`diff --no-color origin/main...${HEAD}`)
    expect(calls.noLazy).toContain(`show ${HEAD}:README.md`)
  })

  test('does not trust a repository that an earlier cd moved the session cwd to', async ($, on) => {
    const calls = world(on, { root: ROOT, cwd: `${ROOT}/../other`, model: OK })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.noLazy).toContain(`diff --no-color origin/main...${HEAD}`)
  })

  test('falls back to origin when gh repo view fails', async ($, on) => {
    const calls = world(on, { remotes: FORK_REMOTES, ghRepoFails: true, model: OK })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.git).toContain(`diff --no-color origin/main...${HEAD}`)
  })

  test('falls back to origin/<base> when the upstream base is not fetched yet', async ($, on) => {
    const calls = world(on, { remotes: FORK_REMOTES, unfetched: true, model: OK })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.git).toContain(`diff --no-color origin/main...${HEAD}`)
  })

  test('does not ask gh for the repository when there is only one remote', async ($, on) => {
    const calls = world(on, { remotes: { origin: 'git@github.com:o/r.git' }, model: OK })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.gh).toEqual([])
    expect(calls.git).toContain(`diff --no-color origin/main...${HEAD}`)
  })

  test('uses the only remote even when it is not named origin', async ($, on) => {
    const calls = world(on, { remotes: { upstream: 'https://github.com/o/r.git' }, model: OK })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.gh).toEqual([])
    expect(calls.git).toContain(`diff --no-color upstream/main...${HEAD}`)
  })

  test('counts a partial clone remote, whose line in git remote -v has [blob:none]', async ($, on) => {
    const remotes = { upstream: 'https://github.com/o/r.git', fork: 'git@github.com:me/r.git' }
    const calls = world(on, { remotes, partial: 'upstream', model: OK })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.gh).toEqual(['repo view --json nameWithOwner,defaultBranchRef'])
    expect(calls.git).toContain(`diff --no-color upstream/main...${HEAD}`)
  })

  test('asks gh when the other remote has a URL that is not a repository', async ($, on) => {
    const calls = world(on, { remotes: { origin: 'git@github.com:o/r.git', local: 'mirror' }, model: OK })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.gh.length).toBe(1)
  })

  test('names the branch and the remote when the default base cannot be resolved', async ($, on) => {
    world(on, { remotes: FORK_REMOTES, defaultBranch: 'develop', model: OK })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(r.deny).toContain('could not resolve the base branch develop (tried upstream/develop, origin/develop and develop)')
  })

  test('checks the branch given with --head instead of HEAD', async ($, on) => {
    const calls = world(on, { model: OK })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --head feature/x --fill' })
    expect(calls.git).toContain(`diff --no-color origin/main...${FEATURE_HEAD}`)
  })

  test('passes without a model call when the branch has no diff', async ($, on) => {
    const calls = world(on, { diff: '', model: OK })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran.length).toBe(1)
    expect(calls.model).toBe(0)
    expect(r.context?.[0]).toContain('there is no diff between origin/main')
  })

  test('does not pass when no document is selected for a large repository', async ($, on) => {
    const calls = world(on, {
      docs: { 'README.md': '# Big\n' + 'x'.repeat(310_000) },
      model: prompt => (prompt.includes('<changed-files>') ? { text: '[]' } : { text: '{"status":"ok"}' }),
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(r.deny).toContain('no documents could be selected')
    expect(calls.ran).toEqual([])
  })

  test('blocks when the check fails and nobody can answer the question', async ($, on) => {
    const calls = world(on, { model: () => ({ reason: 'empty-reply' }) })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(r.deny).toContain('could not run')
    expect(calls.ran).toEqual([])
  })

  test('runs gh pr create when the check fails and the user chooses to continue', async ($, on) => {
    const calls = world(on, { model: () => ({ text: 'not json' }) })
    on('tool.call', { tool: 'AskUserQuestion' }, async ($, e) => {
      const question = e.questions[0]!.question
      return { result: { questions: e.questions, answers: { [question]: 'Create the PR anyway' } } }
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual(['gh pr create --fill'])
    expect(r.context?.[0]).toContain('could not run')
    expect(r.context?.[0]).toContain('the user chose to go ahead anyway')
  })

  test('blocks when the check fails and the user cancels', async ($, on) => {
    const calls = world(on, { model: () => ({ text: 'not json' }) })
    on('tool.call', { tool: 'AskUserQuestion' }, async ($, e) => {
      const question = e.questions[0]!.question
      return { result: { questions: e.questions, answers: { [question]: 'Cancel' } } }
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(r.deny).toBeTruthy()
    expect(calls.ran).toEqual([])
  })

  test('asks in English when the language setting is not set', async ($, on) => {
    const asked: { question: string; options: string[] }[] = []
    const calls = world(on, { model: () => ({ text: 'not json' }) })
    on('tool.call', { tool: 'AskUserQuestion' }, async ($, e) => {
      const q = e.questions[0]!
      asked.push({ question: q.question, options: q.options.map(o => o.label) })
      return { result: { questions: e.questions, answers: { [q.question]: 'Create the PR anyway' } } }
    })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(asked[0]!.question).toContain('docs-sync: could not check the documentation against the implementation (')
    expect(asked[0]!.question).toContain('Create the PR anyway?')
    expect(asked[0]!.options).toEqual(['Create the PR anyway', 'Cancel'])
    expect(calls.ran).toEqual(['gh pr create --fill'])
  })

  test('asks in Japanese when the language setting is Japanese', async ($, on) => {
    const asked: { question: string; options: string[] }[] = []
    const calls = world(on, { language: 'japanese', model: () => ({ text: 'not json' }) })
    on('tool.call', { tool: 'AskUserQuestion' }, async ($, e) => {
      const q = e.questions[0]!
      asked.push({ question: q.question, options: q.options.map(o => o.label) })
      return { result: { questions: e.questions, answers: { [q.question]: 'このまま PR を作成する' } } }
    })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(asked[0]!.question).toContain('docs-sync: 実装とドキュメントの差異を確認できませんでした(')
    expect(asked[0]!.question).toContain('このまま PR を作成しますか?')
    expect(asked[0]!.options).toEqual(['このまま PR を作成する', '中止する'])
    expect(calls.ran).toEqual(['gh pr create --fill'])
  })

  test('asks in English when the language setting is another language', async ($, on) => {
    const asked: { question: string; options: string[] }[] = []
    const calls = world(on, { language: 'french', prs: [OPEN_PR], model: () => ({ text: 'not json' }) })
    on('tool.call', { tool: 'AskUserQuestion' }, async ($, e) => {
      const q = e.questions[0]!
      asked.push({ question: q.question, options: q.options.map(o => o.label) })
      return { result: { questions: e.questions, answers: { [q.question]: 'Cancel' } } }
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'git push' })
    expect(asked[0]!.question).toContain('Push anyway?')
    expect(asked[0]!.options).toEqual(['Push anyway', 'Cancel'])
    expect(r.deny).toBeTruthy()
    expect(calls.ran).toEqual([])
  })
})

// ファイル 1 つ分の差分
const section = (name: string, body: string) => `diff --git a/${name} b/${name}\n${body}`
// 1 つ 100,000 文字ほどの差分。2 つで 1 回の判定に入る
const big = (name: string, size = 100_000) => section(name, `+ ${name} ${'x'.repeat(size)}\n`)
// 判定のプロンプトに含まれる、差分を分けたときの何回目か
const partOf = (prompt: string) => /<part index="(\d+)"/.exec(prompt)?.[1]
// 1 つで判定 1 回分になる大きさのファイルを n 個(src/f00.ts から)
const manyFiles = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`src/f${String(i).padStart(2, '0')}.ts`, big(`f${i}`, 200_000)]))
// docs-sync の問いに answer で答え、問いを questions に記録する
function answering(on: On, answer: string, questions: string[]) {
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e) => {
    const question = e.questions[0]!.question
    questions.push(question)
    return { result: { questions: e.questions, answers: { [question]: answer } } }
  })
}

describe('docs-sync on a large diff', () => {
  test('splits a diff that is too large into parts and checks every part', async ($, on) => {
    const prompts: string[] = []
    const calls = world(on, {
      files: { 'src/a.ts': big('a'), 'src/b.ts': big('b'), 'src/c.ts': big('c'), 'src/d.ts': big('d') },
      model: prompt => (prompts.push(prompt), { text: '{"status":"ok"}' }),
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual(['gh pr create --fill'])
    expect(prompts.map(partOf)).toEqual(['1', '2'])
    expect(prompts[0]).toContain('<changed-files>')
    expect(r.context?.[0]).toContain('in 2 parts')
    // 差分全体を取れているので、ファイルごとに git diff を実行し直さない
    expect(calls.git.some(g => g.includes(':(literal)'))).toBe(false)
    // 削除したファイルがないので、中身を省いた差分を取り直さない
    expect(calls.git.some(g => g.includes('--irreversible-delete'))).toBe(false)
  })

  test('splits a diff just under the budget instead of leaving no room for the documents', async ($, on) => {
    const prompts: string[] = []
    const calls = world(on, {
      files: { 'src/a.ts': big('a', 140_000), 'src/b.ts': big('b', 140_000) },
      docs: { 'README.md': '# Tool\n' + 'd'.repeat(30_000) },
      model: prompt => (prompts.push(prompt), { text: '{"status":"ok"}' }),
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual(['gh pr create --fill'])
    expect(prompts.map(partOf)).toEqual(['1', '2'])
    expect(r.context?.[0]).toContain('against 1 of 1 documents')
  })

  test('leaves out lock files, generated files and binaries', async ($, on) => {
    const prompts: string[] = []
    const calls = world(on, {
      files: {
        'package-lock.json': big('lock'),
        'dist/app.js': big('dist'),
        'logo.png': big('png'),
        'pnpm-lock.yaml': big('pnpm'),
        'src/cli.ts': section('src/cli.ts', '+ renamed --fast to --quick\n'),
      },
      binary: ['logo.png'],
      generated: ['dist/app.js'],
      model: prompt => (prompts.push(prompt), { text: '{"status":"ok"}' }),
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual(['gh pr create --fill'])
    expect(prompts.length).toBe(1)
    expect(prompts[0]).toContain('renamed --fast to --quick')
    expect(prompts[0]).not.toContain('xxxxxxxxxx')
    // 外した後は 1 回で済むので、分けて判定しているとは伝えない
    expect(prompts[0]).not.toContain('<part')
    expect(r.context?.[0]).toContain('leaving out 4 files')
  })

  test('leaves out the contents of deleted files, and checks in one go when the rest fits', async ($, on) => {
    const prompts: string[] = []
    const calls = world(on, {
      files: { 'src/old.ts': big('old', 400_000), 'src/cli.ts': section('src/cli.ts', '+ renamed --fast to --quick\n') },
      deleted: ['src/old.ts'],
      model: prompt => (prompts.push(prompt), { text: '{"status":"ok"}' }),
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual(['gh pr create --fill'])
    expect(prompts.length).toBe(1)
    expect(prompts[0]).not.toContain('<part')
    expect(prompts[0]).toContain('diff --git a/src/old.ts b/src/old.ts\ndeleted file mode 100644')
    expect(prompts[0]).not.toContain('xxxxxxxxxx')
    expect(prompts[0]).toContain('renamed --fast to --quick')
    expect(r.context?.[0]).toContain('found no mismatch')
  })

  test('keeps the contents of deleted files when the whole diff fits', async ($, on) => {
    const prompts: string[] = []
    const calls = world(on, {
      files: { 'src/old.ts': section('src/old.ts', 'deleted file mode 100644\n- export const fast = true\n') },
      deleted: ['src/old.ts'],
      model: prompt => (prompts.push(prompt), { text: '{"status":"ok"}' }),
    })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(prompts[0]).toContain('- export const fast = true')
    expect(calls.git.some(g => g.includes('--irreversible-delete'))).toBe(false)
  })

  test('tells Claude to run again when the diff without the contents of deleted files cannot be taken', async ($, on) => {
    const calls = world(on, {
      files: { 'src/old.ts': big('old', 400_000) },
      deleted: ['src/old.ts'],
      leanFails: true,
      model: OK,
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual([])
    expect(calls.model).toBe(0)
    expect(r.deny).toContain(`git diff --irreversible-delete origin/main...${HEAD} failed`)
    expect(r.deny).toContain('Run gh pr create again')
  })

  test('leaves out the contents of deleted files when it takes the diff file by file', async ($, on) => {
    const prompts: string[] = []
    world(on, {
      files: { 'src/old.ts': big('old'), 'src/cli.ts': section('src/cli.ts', '+ renamed --fast to --quick\n') },
      deleted: ['src/old.ts'],
      truncated: true,
      model: prompt => (prompts.push(prompt), { text: '{"status":"ok"}' }),
    })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(prompts.length).toBe(1)
    expect(prompts[0]).toContain('deleted file mode 100644')
    expect(prompts[0]).not.toContain('xxxxxxxxxx')
  })

  test('keeps checking the other parts after a drift and reports all findings together', async ($, on) => {
    const calls = world(on, {
      files: { 'src/a.ts': big('a'), 'src/b.ts': big('b'), 'src/c.ts': big('c') },
      model: prompt => ({
        text: JSON.stringify({ status: 'drift', findings: [{ doc: 'README.md', issue: `mismatch in part ${partOf(prompt)}`, fix: 'update it' }] }),
      }),
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual([])
    expect(calls.model).toBe(2)
    expect(r.deny).toContain('mismatch in part 1')
    expect(r.deny).toContain('mismatch in part 2')
  })

  test('splits the diff by file when the whole diff is cut at 4 MiB', async ($, on) => {
    const calls = world(on, { files: { 'src/cli.ts': '+ renamed --fast to --quick\n' }, truncated: true, model: OK })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual(['gh pr create --fill'])
    expect(r.context?.[0]).toContain('found no mismatch')
  })

  test('runs every git and gh command with fsmonitor, external diff and textconv turned off', async ($, on) => {
    const calls = world(on, { files: { 'src/cli.ts': '+ renamed --fast to --quick\n' }, truncated: true, model: OK })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(r.context?.[0]).toContain('found no mismatch')
    expect(calls.unsafe).toEqual([])
    expect(calls.git).toContain(`diff --no-color --irreversible-delete --no-renames origin/main...${HEAD} -- :(literal)src/cli.ts`)
    expect(calls.git).toContain(`show ${HEAD}:README.md`)
    expect(calls.gh).toEqual(['repo view --json nameWithOwner,defaultBranchRef'])
  })

  test('asks the user about the files it could not check, and remembers the choice for the commit', async ($, on) => {
    const questions: string[] = []
    const calls = world(on, { files: { 'src/a.ts': big('a'), 'src/huge.ts': big('huge', 310_000), 'src/b.ts': big('b') }, model: OK })
    on('tool.call', { tool: 'AskUserQuestion' }, async ($, e) => {
      const question = e.questions[0]!.question
      questions.push(question)
      return { result: { questions: e.questions, answers: { [question]: 'Create the PR anyway' } } }
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual(['gh pr create --fill'])
    expect(calls.model).toBe(1)
    expect(questions[0]).toContain('src/huge.ts')
    expect(r.context?.[0]).toContain('the user chose to go ahead anyway')

    // 同じコミットでもう一度実行しても、判定も質問もしない
    const again = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran.length).toBe(2)
    expect(calls.model).toBe(1)
    expect(questions.length).toBe(1)
    expect(again.context?.[0]).toContain('already chose to go ahead')
  })

  test('checks at most 5 parts and tells Claude what to offer when nobody can answer', async ($, on) => {
    const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`src/f${String(i).padStart(2, '0')}.ts`, big(`f${i}`)]))
    const calls = world(on, { files, model: OK })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual([])
    expect(calls.model).toBe(5)
    expect(r.deny).toContain('only 5 are checked')
    expect(r.deny).toContain('This does not mean that the documentation is out of date')
    expect(r.deny).toContain('Split the branch into smaller pull requests')
    expect(r.deny).toContain('run gh pr create themselves')
  })

  test('does not ask before checking when the diff fits in 5 parts', async ($, on) => {
    const questions: string[] = []
    const calls = world(on, { files: manyFiles(5), model: OK })
    answering(on, 'Check all of it', questions)
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.model).toBe(5)
    expect(questions).toEqual([])
    expect(r.context?.[0]).toContain('in 5 parts')
  })

  test('asks before checking when the diff needs more than 5 parts, and checks all of it when the user chooses so', async ($, on) => {
    const questions: string[] = []
    const calls = world(on, { files: manyFiles(12), model: OK })
    answering(on, 'Check all of it', questions)
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual(['gh pr create --fill'])
    expect(calls.model).toBe(12)
    expect(questions).toEqual(['docs-sync: the diff is large, and checking all of it takes 12 checks (up to 10 minutes each, 3 at a time, 40 minutes at worst). How do you want to go ahead?'])
    expect(r.context?.[0]).toContain('in 12 parts')

    // 全部判定して通ったコミットは、もう判定も質問もしない
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.model).toBe(12)
    expect(questions.length).toBe(1)
  })

  test('checks 5 parts and goes ahead without asking again when the user chooses so beforehand', async ($, on) => {
    const questions: string[] = []
    const calls = world(on, { files: manyFiles(7), model: OK })
    answering(on, 'Check 5 parts only, and go ahead without checking the rest', questions)
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual(['gh pr create --fill'])
    expect(calls.model).toBe(5)
    expect(questions.length).toBe(1)
    expect(r.context?.[0]).toContain('checked 5 of the 7 parts')
    expect(r.context?.[0]).toContain('The user chose beforehand to go ahead without checking the other 2 parts (2 files): src/f05.ts, src/f06.ts')

    // 同じコミットでは、もう判定も質問もしない
    const again = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran.length).toBe(2)
    expect(calls.model).toBe(5)
    expect(questions.length).toBe(1)
    expect(again.context?.[0]).toContain('already chose to go ahead')
  })

  test('forgets the answer and asks again when the user denies the command', async ($, on) => {
    const questions: string[] = []
    const calls = world(on, { files: manyFiles(7), model: OK, deniedRuns: 1 })
    answering(on, 'Check 5 parts only, and go ahead without checking the rest', questions)
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(r.deny).toBe('The user denied this command')
    expect(calls.ran).toEqual([])

    // 拒否されたので、コミットは記録せず、問いへの答えも忘れる(選び直せるように)。次はまた聞いて判定する
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual(['gh pr create --fill'])
    expect(questions.length).toBe(2)
    expect(calls.model).toBe(10)
  })

  test('asks again when the diff grows and more parts would be left unchecked', async ($, on) => {
    const questions: string[] = []
    const files = manyFiles(7)
    let drift = true
    const calls = world(on, { files, model: prompt => (drift ? DRIFT(prompt) : OK(prompt)) })
    answering(on, 'Check 5 parts only, and go ahead without checking the rest', questions)
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(questions.length).toBe(1)
    // 同じ PR で差分が 9 回分に増えると、確認しない分が増えるので聞き直す
    drift = false
    Object.assign(files, manyFiles(9))
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(questions.length).toBe(2)
    expect(questions[1]).toContain('takes 9 checks')
    expect(calls.model).toBe(10)
  })

  test('keeps the answer to check all of it when the diff grows within the limit', async ($, on) => {
    const questions: string[] = []
    const files = manyFiles(7)
    let drift = true
    const calls = world(on, { files, model: prompt => (drift ? DRIFT(prompt) : OK(prompt)) })
    answering(on, 'Check all of it', questions)
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    drift = false
    Object.assign(files, manyFiles(9))
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(questions.length).toBe(1)
    expect(calls.model).toBe(16)
  })

  test('asks again for a later pull request from the same branch, which starts from another point of the base', async ($, on) => {
    const questions: string[] = []
    const opts = { files: manyFiles(7), mergeBase: 'release1', model: DRIFT }
    world(on, opts)
    answering(on, 'Check all of it', questions)
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    opts.mergeBase = 'release2'
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(questions.length).toBe(2)
  })

  test('uses the name of the branch itself, not the base it tracks, for the pull request', async ($, on) => {
    // git switch -c fix/foo origin/main のように、base を追跡しているブランチ
    const questions: string[] = []
    let drift = true
    const calls = world(on, { files: manyFiles(7), upstream: 'main', prs: [OPEN_PR], model: prompt => (drift ? DRIFT(prompt) : OK(prompt)) })
    answering(on, 'Check all of it', questions)
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    drift = false
    // PR の head(fix/foo)への push で、同じ PR として聞かない
    await $.tool.call({ tool: 'Bash', command: 'git push origin fix/foo' })
    expect(questions.length).toBe(1)
    expect(calls.model).toBe(14)
  })

  test('uses the name of the branch itself in a fork, where it tracks the main of the fork and the base is upstream/main', async ($, on) => {
    const questions: string[] = []
    let drift = true
    const calls = world(on, { files: manyFiles(7), remotes: FORK_REMOTES, upstream: 'main', model: prompt => (drift ? DRIFT(prompt) : OK(prompt)) })
    answering(on, 'Check all of it', questions)
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    drift = false
    // PR のブランチを fix/foo と明示しても、同じ PR として聞かない
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --head fix/foo --fill' })
    expect(questions.length).toBe(1)
    expect(calls.model).toBe(14)
    expect(calls.git).toContain(`diff --no-color upstream/main...${HEAD}`)
  })

  test('uses the name of the tracked branch for the pull request, so that a push to it does not ask again', async ($, on) => {
    const questions: string[] = []
    let drift = true
    const calls = world(on, {
      files: manyFiles(7),
      upstream: 'feature/foo',
      prs: [{ ...OPEN_PR, headRefName: 'feature/foo' }],
      model: prompt => (drift ? DRIFT(prompt) : OK(prompt)),
    })
    answering(on, 'Check all of it', questions)
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    drift = false
    await $.tool.call({ tool: 'Bash', command: 'git push origin fix/foo:feature/foo' })
    expect(questions.length).toBe(1)
    expect(calls.model).toBe(14)
  })

  test('does not ask again for the same pull request after the user chose to check all of it and fixed a drift', async ($, on) => {
    const questions: string[] = []
    let drift = true
    const calls = world(on, { files: manyFiles(7), model: prompt => (drift ? DRIFT(prompt) : OK(prompt)) })
    answering(on, 'Check all of it', questions)
    const blocked = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(blocked.deny).toContain('says --fast but the CLI now takes --quick')
    expect(calls.model).toBe(7)

    // ドキュメントを直してやり直す。同じ PR(ブランチ)なので聞かずに、全部を判定し直す
    drift = false
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(questions.length).toBe(1)
    expect(calls.model).toBe(14)
    expect(calls.ran).toEqual(['gh pr create --fill'])
    expect(r.context?.[0]).toContain('in 7 parts, as the user chose earlier for this pull request to check all of it')
  })

  test('uses the answer for the pull request when a push updates it', async ($, on) => {
    const questions: string[] = []
    let drift = true
    const calls = world(on, { files: manyFiles(7), prs: [OPEN_PR], model: prompt => (drift ? DRIFT(prompt) : OK(prompt)) })
    answering(on, 'Check 5 parts only, and go ahead without checking the rest', questions)
    await $.tool.call({ tool: 'Bash', command: 'git push origin fix/foo' })
    drift = false
    const r = await $.tool.call({ tool: 'Bash', command: 'git push origin fix/foo' })
    expect(questions.length).toBe(1)
    expect(calls.model).toBe(10)
    expect(r.context?.[0]).toContain('The user chose earlier for this pull request to go ahead without checking the other 2 parts')
  })

  test('asks again for another branch, and after the user cancelled', async ($, on) => {
    const questions: string[] = []
    world(on, { files: manyFiles(7), model: OK })
    on('tool.call', { tool: 'AskUserQuestion' }, async ($, e) => {
      const question = e.questions[0]!.question
      questions.push(question)
      return { result: { questions: e.questions, answers: { [question]: questions.length === 1 ? 'Cancel' : 'Check all of it' } } }
    })
    // 中止は覚えないので、同じブランチでもまた聞く
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(questions.length).toBe(2)
    // 別のブランチの PR では、また聞く
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --head feature/x --fill' })
    expect(questions.length).toBe(3)
  })

  test('does not ask again about the parts the user chose not to check when other files cannot be checked', async ($, on) => {
    const questions: string[] = []
    const calls = world(on, { files: { ...manyFiles(7), 'src/huge.ts': big('huge', 310_000) }, model: OK })
    on('tool.call', { tool: 'AskUserQuestion' }, async ($, e) => {
      const question = e.questions[0]!.question
      questions.push(question)
      const answer = questions.length === 1 ? 'Check 5 parts only, and go ahead without checking the rest' : 'Create the PR anyway'
      return { result: { questions: e.questions, answers: { [question]: answer } } }
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.model).toBe(5)
    expect(calls.ran).toEqual(['gh pr create --fill'])
    expect(questions[1]).toContain('src/huge.ts')
    expect(questions[1]).not.toContain('src/f05.ts')
    expect(questions[1]).not.toContain('only 5 are checked')
    // 判定していない残りの回まで、ずれがないとは伝えない
    expect(r.context?.[0]).toContain('1 changed files could not be checked (1 too large to check on their own), and the parts that were checked have no mismatch. The user chose beforehand not to check the other 2 parts (2 files), so they were not checked either')
    expect(r.context?.[0]).not.toContain('the rest has no mismatch')
  })

  test('blocks with the findings and the files left unchecked when the 5 parts find a drift', async ($, on) => {
    const questions: string[] = []
    const calls = world(on, { files: manyFiles(7), model: DRIFT })
    answering(on, 'Check 5 parts only, and go ahead without checking the rest', questions)
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual([])
    expect(questions.length).toBe(1)
    expect(r.deny).toContain('says --fast but the CLI now takes --quick')
    expect(r.deny).toContain('src/f05.ts, src/f06.ts')
  })

  test('blocks without checking or asking again when the user cancels beforehand', async ($, on) => {
    const questions: string[] = []
    const calls = world(on, { files: manyFiles(7), model: OK })
    answering(on, 'Cancel', questions)
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual([])
    expect(calls.model).toBe(0)
    expect(questions.length).toBe(1)
    expect(r.deny).toContain('the diff needs 7 parts to check in full, and the user chose not to check it')
    expect(r.deny).toContain('Split the branch into smaller pull requests')
  })

  test('checks at most 20 parts when the user chooses to check all of it, and asks about the rest afterwards', async ($, on) => {
    const questions: string[] = []
    const calls = world(on, { files: manyFiles(22), model: OK })
    on('tool.call', { tool: 'AskUserQuestion' }, async ($, e) => {
      const question = e.questions[0]!.question
      questions.push(question)
      const answer = questions.length === 1 ? 'Check up to 20 parts' : 'Create the PR anyway'
      return { result: { questions: e.questions, answers: { [question]: answer } } }
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.model).toBe(20)
    expect(questions[0]).toContain('takes 22 checks, but at most 20 can run (up to 10 minutes each, 3 at a time, 1.5 hours at worst)')
    expect(questions[1]).toContain('the diff needed 22 parts and only 20 are checked')
    expect(questions[1]).toContain('src/f20.ts')
    expect(calls.ran).toEqual(['gh pr create --fill'])
    expect(r.context?.[0]).toContain('the user chose to go ahead anyway')
  })

  test('asks in Japanese before checking when the language setting is Japanese', async ($, on) => {
    const questions: string[] = []
    const calls = world(on, { files: manyFiles(6), model: OK, language: 'japanese' })
    answering(on, '全部判定する', questions)
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.model).toBe(6)
    expect(questions).toEqual(['docs-sync: 差分が大きく、全部を確認するには 6 回の判定が要ります(1 回最大 10 分で、3 回ずつ同時に判定するので、最悪 20 分ほど)。どう進めますか?'])
  })

  test('rounds the worst wait up to the next half hour, so as not to show it shorter', async ($, on) => {
    const questions: string[] = []
    world(on, { files: manyFiles(19), model: OK })
    answering(on, 'Cancel', questions)
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    // 3 回ずつで 7 巡、70 分
    expect(questions[0]).toContain('takes 19 checks (up to 10 minutes each, 3 at a time, 1.5 hours at worst)')
  })

  test('puts the findings for the same document together and asks to apply them all when they come from different parts', async ($, on) => {
    const finding = (doc: string, issue: string) => ({ doc, issue, fix: `fix ${issue}` })
    const calls = world(on, {
      docs: { 'README.md': '# Tool\n', 'docs/a.md': '# A\n' },
      files: { 'src/a.ts': big('a'), 'src/b.ts': big('b'), 'src/c.ts': big('c') },
      model: prompt => {
        const findings =
          partOf(prompt) === '1' ? [finding('README.md', 'part one says'), finding('docs/a.md', 'a is off')] : [finding('./README.md', 'part two says')]
        return { text: JSON.stringify({ status: 'drift', findings }) }
      },
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual([])
    const lines = (r.deny ?? '').split('\n').filter(l => l.startsWith('- '))
    expect(lines).toEqual([
      '- README.md: part one says (suggested fix: fix part one says)',
      '- ./README.md: part two says (suggested fix: fix part two says)',
      '- docs/a.md: a is off (suggested fix: fix a is off)',
    ])
    expect(r.deny).toContain('some documents have findings from more than one part (README.md)')
    expect(r.deny).toContain('apply all of them together')
  })

  test('treats differently written paths of the same document as one, and leaves out findings without a document', async ($, on) => {
    const finding = (doc: string, issue: string) => ({ doc, issue, fix: '' })
    world(on, {
      files: { 'src/a.ts': big('a'), 'src/b.ts': big('b'), 'src/c.ts': big('c') },
      model: prompt => {
        const findings = partOf(prompt) === '1' ? [finding('README.md', 'one'), finding('', 'no doc one')] : [finding('/README.md', 'two'), finding('', 'no doc two')]
        return { text: JSON.stringify({ status: 'drift', findings }) }
      },
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    const lines = (r.deny ?? '').split('\n').filter(l => l.startsWith('- '))
    expect(lines).toEqual(['- README.md: one', '- /README.md: two', '- (no document given): no doc one', '- (no document given): no doc two'])
    expect(r.deny).toContain('more than one part (README.md).')
    expect(r.deny).toContain('If two of them point at the same change, make that change once.')
  })

  test('does not ask to apply findings together when the same part reports them', async ($, on) => {
    const finding = (issue: string) => ({ doc: 'README.md', issue, fix: '' })
    world(on, {
      files: { 'src/a.ts': big('a'), 'src/b.ts': big('b'), 'src/c.ts': big('c') },
      model: prompt => ({ text: JSON.stringify(partOf(prompt) === '1' ? { status: 'drift', findings: [finding('one'), finding('two')] } : { status: 'ok' }) }),
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(r.deny).toContain('- README.md: one')
    expect(r.deny).toContain('- README.md: two')
    expect(r.deny).not.toContain('more than one part')
  })

  test('reports the drift it found together with the files it could not check', async ($, on) => {
    const calls = world(on, { files: { 'src/a.ts': big('a'), 'src/b.ts': big('b'), 'src/huge.ts': big('huge', 310_000) }, model: DRIFT })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual([])
    expect(r.deny).toContain('says --fast but the CLI now takes --quick')
    expect(r.deny).toContain('these changed files were not checked: src/huge.ts')
  })

  test('shows the progress of the parts in the language of the setting, and clears it at the end', async ($, on) => {
    const shown: (string | undefined)[] = []
    world(on, { language: 'japanese', files: { 'src/a.ts': big('a'), 'src/b.ts': big('b'), 'src/c.ts': big('c') }, model: OK })
    on('ui.status', async ($, e) => {
      shown.push(e.text)
      return { value: undefined }
    })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(shown).toEqual([
      '差分を分けて確認しています(2 回中 0 回が完了)',
      '差分を分けて確認しています(2 回中 1 回が完了)',
      '差分を分けて確認しています(2 回中 2 回が完了)',
      undefined,
    ])
  })

  test('shows the progress of the parts in English when the language setting is not set', async ($, on) => {
    const shown: (string | undefined)[] = []
    world(on, { files: { 'src/a.ts': big('a'), 'src/b.ts': big('b'), 'src/c.ts': big('c') }, model: OK })
    on('ui.status', async ($, e) => {
      shown.push(e.text)
      return { value: undefined }
    })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(shown).toEqual([
      'checking the diff in parts (0 of 2 done)',
      'checking the diff in parts (1 of 2 done)',
      'checking the diff in parts (2 of 2 done)',
      undefined,
    ])
  })

  test('checks up to 3 parts at the same time, and puts the findings in the order of the parts', async ($, on) => {
    const calls = world(on, {
      files: manyFiles(5),
      modelDelayMs: 5,
      model: prompt => ({
        text: JSON.stringify({ status: 'drift', findings: [{ doc: 'README.md', issue: `mismatch in part ${partOf(prompt)}`, fix: 'update it' }] }),
      }),
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.model).toBe(5)
    expect(calls.maxInFlight).toBe(3)
    const order = [...(r.deny ?? '').matchAll(/mismatch in part (\d)/g)].map(m => m[1])
    expect(order).toEqual(['1', '2', '3', '4', '5'])
  })

  test('calls a part again later when it fails for a rate limit, and passes when the call made again answers', async ($, on) => {
    let failed = 0
    const calls = world(on, {
      files: manyFiles(3),
      // 1 回目の失敗では、ほかの回の呼び出しが終わるのを待ち、2 回目の失敗では待つ相手がいないので、すぐに呼び直す
      model: prompt =>
        partOf(prompt) === '1' && failed++ < 2
          ? { reason: 'api-error', error: 'rate_limit', status: 429, delayMs: 5 }
          : { text: '{"status":"ok"}', delayMs: partOf(prompt) === '1' ? 0 : 20 },
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual(['gh pr create --fill'])
    expect(calls.model).toBe(5)
    expect(r.context?.[0]).toContain('in 3 parts')
  })

  test('calls a part again only after another call ends, not at once', async ($, on) => {
    // 呼び出しのたびに、その回と、そのとき呼び出し中の数(自分を含む)を記録する
    const log: string[] = []
    let failed = 0
    const calls = world(on, {
      files: manyFiles(2),
      model: prompt => {
        log.push(`part ${partOf(prompt)} with ${calls.inFlight} in flight`)
        if (partOf(prompt) === '2') return { text: '{"status":"ok"}', delayMs: 20 }
        return failed++ < 1 ? { reason: 'api-error', error: 'rate_limit', status: 429, delayMs: 5 } : { text: '{"status":"ok"}' }
      },
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual(['gh pr create --fill'])
    // 1 回目の呼び直しは、2 回目の呼び出しが終わってから(呼び出し中は自分だけ)
    expect(log).toEqual(['part 1 with 1 in flight', 'part 2 with 2 in flight', 'part 1 with 1 in flight'])
    expect(r.context?.[0]).toContain('in 2 parts')
  })

  test('calls a part again at once only one time when no other call is running', async ($, on) => {
    // lock ファイルを外すと 1 回分に入るので、呼び直しを待つ相手がいない
    const calls = world(on, {
      files: { 'package-lock.json': big('lock', 400_000), 'src/cli.ts': section('src/cli.ts', '+ renamed --fast to --quick\n') },
      model: () => ({ reason: 'api-error', error: 'overloaded', status: 529 }),
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.model).toBe(2)
    expect(r.deny).toContain('api-error: overloaded (529)')
  })

  test('gives up on a part after calling it again twice, and tells which API error it was', async ($, on) => {
    const calls = world(on, {
      files: manyFiles(3),
      // ほかの回の呼び出しが終わるのを待ってから呼び直せるよう、ほかの回は時間をかける
      model: prompt =>
        partOf(prompt) === '2' ? { reason: 'api-error', error: 'overloaded', status: 529 } : { text: '{"status":"ok"}', delayMs: 10 },
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual([])
    expect(calls.model).toBe(5)
    expect(r.deny).toContain('a part failed: model call failed (api-error: overloaded (529))')
    expect(r.deny).toContain('Run gh pr create again')
  })

  test('does not call a part again for an API error that does not clear on its own', async ($, on) => {
    const calls = world(on, {
      files: manyFiles(3),
      model: prompt => (partOf(prompt) === '1' ? { reason: 'api-error', error: 'invalid_request', status: 400 } : { text: '{"status":"ok"}' }),
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.model).toBe(3)
    expect(r.deny).toContain('api-error: invalid_request (400)')
  })

  test('calls once more at once when the only check fails for an overloaded API', async ($, on) => {
    let failed = 0
    const calls = world(on, { model: () => (failed++ < 1 ? { reason: 'api-error', error: 'overloaded', status: 529 } : { text: '{"status":"ok"}' }) })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual(['gh pr create --fill'])
    expect(calls.model).toBe(2)
    expect(r.context?.[0]).toContain('found no mismatch')
  })

  test('checks the other parts when one part fails', async ($, on) => {
    const calls = world(on, {
      files: { 'src/a.ts': big('a'), 'src/b.ts': big('b'), 'src/c.ts': big('c') },
      model: prompt => (partOf(prompt) === '1' ? { reason: 'empty-reply' } : { text: '{"status":"ok"}' }),
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual([])
    expect(calls.model).toBe(2)
    expect(r.deny).toContain('a part failed: model call failed (empty-reply after 0 output tokens)')
    expect(r.deny).toContain(`Run gh pr create again`)
  })

  test('calls again with a smaller cap when the model refuses the cap for being over its output limit', async ($, on) => {
    const calls = world(on, { outputLimit: 8192, model: OK })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(r.deny).toBeUndefined()
    expect(calls.ran).toEqual(['gh pr create --fill'])
    expect(calls.maxTokens).toEqual([32000, 4096])
  })

  test('says the model call was refused when even the smaller cap is refused', async ($, on) => {
    const calls = world(on, { outputLimit: 1024, model: OK })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual([])
    expect(calls.maxTokens).toEqual([32000, 4096])
    // テストでは、投げた hook が飛ばされて別の理由で拒否されるので、理由の文言までは見ない
    expect(r.deny).toContain('the model call was refused (')
  })

  test('says the reply was cut off when the model reaches the cap in the middle of its answer', async ($, on) => {
    const calls = world(on, { model: () => ({ text: '{"status":"dri', outputTokens: 32000 }) })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual([])
    expect(r.deny).toContain('could not read the model reply (it was cut off at the limit of 32000 output tokens)')
  })

  test('asks for the findings in English in every part, so that the parts do not mix languages', async ($, on) => {
    const calls = world(on, {
      files: { 'src/a.ts': big('a'), 'src/b.ts': big('b'), 'src/c.ts': big('c') },
      model: OK,
    })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.model).toBe(2)
    for (const system of calls.systems) expect(system).toContain('Write "issue" and "fix" in English')
  })

  test('says the model used up its output tokens when it stops before writing an answer', async ($, on) => {
    const calls = world(on, { model: () => ({ reason: 'empty-reply', outputTokens: 32000 }) })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual([])
    expect(r.deny).toContain('model call failed (empty-reply: the model used all 32000 output tokens before writing an answer)')
  })

  test('says the model call timed out when it ends as aborted after the time limit', async ($, on) => {
    const calls = world(on, { model: () => ({ reason: 'aborted', elapsed: 10 * 60 * 1000 }) })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual([])
    expect(r.deny).toContain('model call failed (timed out after 10 minutes)')
  })

  test('says the model call was aborted when it ends as aborted before the time limit', async ($, on) => {
    const calls = world(on, { model: () => ({ reason: 'aborted', elapsed: 10 * 60 * 1000 - 1 }) })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual([])
    expect(r.deny).toContain('model call failed (aborted)')
    expect(r.deny).not.toContain('timed out')
  })

  test('does not count the time of a refused call when the call made again times out', async ($, on) => {
    const calls = world(on, {
      outputLimit: 8192,
      refusedElapsed: 9 * 60 * 1000,
      model: () => ({ reason: 'aborted', elapsed: 2 * 60 * 1000 }),
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual([])
    expect(calls.maxTokens).toEqual([32000, 4096])
    expect(r.deny).toContain('model call failed (aborted)')
    expect(r.deny).not.toContain('timed out')
  })

  test('keeps the findings of the other parts when the clock cannot be read after a part is aborted', async ($, on) => {
    const calls = world(on, {
      files: { 'src/a.ts': big('a'), 'src/b.ts': big('b'), 'src/c.ts': big('c') },
      clockFails: true,
      model: prompt => (partOf(prompt) === '2' ? { reason: 'aborted' } : DRIFT(prompt)),
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual([])
    expect(calls.model).toBe(2)
    // 時計を読めなくても、1 回目の指摘は捨てず、判定できなかった回のファイルを示す
    expect(r.deny).toContain('README.md: says --fast but the CLI now takes --quick')
    expect(r.deny).toContain('these changed files were not checked: src/c.ts')
  })

  test('tells Claude to run again, not that the file is too large, when git diff fails for a file', async ($, on) => {
    const calls = world(on, {
      files: { 'src/a.ts': section('src/a.ts', '+ a\n'), 'src/b.ts': section('src/b.ts', '+ b\n') },
      truncated: true,
      unreadable: ['src/b.ts'],
      model: OK,
    })
    const r = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran).toEqual([])
    expect(r.deny).toContain('git diff failed for 1')
    expect(r.deny).not.toContain('too large to check on their own')
    expect(r.deny).toContain('Run gh pr create again')
  })

  test('does not remember the choice to go ahead after a failure that may be temporary', async ($, on) => {
    const questions: string[] = []
    const calls = world(on, { model: () => ({ reason: 'empty-reply' }) })
    on('tool.call', { tool: 'AskUserQuestion' }, async ($, e) => {
      const question = e.questions[0]!.question
      questions.push(question)
      return { result: { questions: e.questions, answers: { [question]: 'Create the PR anyway' } } }
    })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    expect(calls.ran.length).toBe(2)
    expect(calls.model).toBe(2)
    expect(questions.length).toBe(2)
  })
})

describe('docs-sync on git push', () => {
  test('blocks a push to a branch with an open PR when the docs drift', async ($, on) => {
    const calls = world(on, { prs: [OPEN_PR], model: DRIFT })
    const r = await $.tool.call({ tool: 'Bash', command: 'git push' })
    expect(r.deny).toContain('docs-sync: the push was blocked')
    expect(r.deny).toContain('README.md: says --fast but the CLI now takes --quick')
    expect(r.deny).toContain('Commit the fixes and push again')
    expect(calls.gh).toEqual(['pr list --state open --limit 1000 --json number,url,baseRefName,headRefName,headRepository,headRepositoryOwner'])
    expect(calls.git).toContain(`diff --no-color origin/main...${HEAD}`)
    expect(calls.ran).toEqual([])
  })

  test('lets the push run and tells Claude when the docs match', async ($, on) => {
    const calls = world(on, { prs: [OPEN_PR], model: OK })
    const r = await $.tool.call({ tool: 'Bash', command: 'git push origin HEAD' })
    expect(calls.ran).toEqual(['git push origin HEAD'])
    expect(r.context?.[0]).toContain('docs-sync: the documentation check ran before this git push')
    expect(r.context?.[0]).toContain('for PR #5 (fix/foo)')
  })

  test('does not check a push to a branch without an open PR', async ($, on) => {
    const calls = world(on, { prs: [{ ...OPEN_PR, state: 'MERGED' }, { ...OPEN_PR, number: 6, headRefName: 'other' }], model: DRIFT })
    const r = await $.tool.call({ tool: 'Bash', command: 'git push -u origin fix/foo' })
    expect(calls.ran).toEqual(['git push -u origin fix/foo'])
    expect(calls.model).toBe(0)
    expect(r.context).toBe(undefined)
  })

  test('does not check a push to another remote than the repository the PR comes from', async ($, on) => {
    const calls = world(on, { prs: [OPEN_PR], model: DRIFT })
    await $.tool.call({ tool: 'Bash', command: 'git push fork' })
    expect(calls.ran).toEqual(['git push fork'])
    expect(calls.model).toBe(0)
  })

  test('checks a push to a fork when the PR comes from that fork', async ($, on) => {
    const calls = world(on, { prs: [{ ...OPEN_PR, owner: 'me' }], model: DRIFT })
    const r = await $.tool.call({ tool: 'Bash', command: 'git push fork' })
    expect(r.deny).toContain('the push was blocked')
    expect(calls.ran).toEqual([])
  })

  test('checks a push to a fork against the base in the repository the PR goes to', async ($, on) => {
    const calls = world(on, { remotes: FORK_REMOTES, prs: [{ ...OPEN_PR, owner: 'me' }], model: DRIFT })
    const r = await $.tool.call({ tool: 'Bash', command: 'git push origin fix/foo' })
    expect(r.deny).toContain('the push was blocked')
    expect(calls.git).toContain(`diff --no-color upstream/main...${HEAD}`)
  })

  test('does not check the push again for a commit that passed with gh pr create', async ($, on) => {
    const calls = world(on, { prs: [OPEN_PR], model: OK })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    await $.tool.call({ tool: 'Bash', command: 'git push' })
    expect(calls.model).toBe(1)
    expect(calls.ran.length).toBe(2)
  })

  test('checks a push in the same command as gh pr create only once, as gh pr create', async ($, on) => {
    const calls = world(on, { prs: [OPEN_PR], model: OK })
    const r = await $.tool.call({ tool: 'Bash', command: 'git push -u origin fix/foo && gh pr create --fill' })
    expect(calls.gh).toEqual(['repo view --json nameWithOwner,defaultBranchRef'])
    expect(calls.model).toBe(1)
    expect(r.context?.[0]).toContain('before this gh pr create')
  })

  test('does not ask the user when the push runs outside a repository it can find', async ($, on) => {
    const calls = world(on, { prs: [OPEN_PR], model: DRIFT })
    const r = await $.tool.call({ tool: 'Bash', command: 'cd "$DIR" && git push' })
    expect(r.deny).toBe(undefined)
    expect(calls.ran.length).toBe(1)
    expect(calls.gh).toEqual([])
  })

  test('does not check a branch deletion or a dry run', async ($, on) => {
    const calls = world(on, { prs: [OPEN_PR], model: DRIFT })
    for (const command of ['git push origin --delete fix/foo', 'git push origin :fix/foo', 'git push -n']) {
      await $.tool.call({ tool: 'Bash', command })
    }
    expect(calls.ran.length).toBe(3)
    expect(calls.model).toBe(0)
  })

  test('asks Claude to split the command when it commits before pushing to a branch with an open PR', async ($, on) => {
    const calls = world(on, { prs: [OPEN_PR], model: OK })
    const r = await $.tool.call({ tool: 'Bash', command: 'git add -A && git commit -m fix && git push' })
    expect(r.deny).toContain('the push was blocked because this command runs git add before git push')
    expect(r.deny).toContain('run git push as a separate command')
    expect(calls.model).toBe(0)
    expect(calls.ran).toEqual([])
  })

  test('asks Claude to split the command when the push target depends on a branch the command may change', async ($, on) => {
    const calls = world(on, { prs: [], model: OK })
    for (const command of ['git checkout feature/x && git push', 'gh pr checkout 12 && git push origin', 'git commit -m x && git push origin HEAD']) {
      const r = await $.tool.call({ tool: 'Bash', command })
      expect(r.deny).toContain('the push was blocked because this command runs')
    }
    expect(calls.gh).toEqual([])
    expect(calls.ran).toEqual([])
  })

  test('lets a commit and a push in one command run when the branch has no open PR', async ($, on) => {
    const calls = world(on, { prs: [], model: DRIFT })
    const r = await $.tool.call({ tool: 'Bash', command: 'git commit -m fix && git push -u origin fix/foo' })
    expect(r.deny).toBe(undefined)
    expect(calls.ran.length).toBe(1)
  })

  test('asks Claude to split the command when it commits before gh pr create', async ($, on) => {
    const calls = world(on, { model: OK })
    const r = await $.tool.call({ tool: 'Bash', command: 'git commit -m fix && git push -u origin fix/foo && gh pr create --fill' })
    expect(r.deny).toContain('PR creation was blocked because this command runs git commit before gh pr create')
    expect(calls.git).toEqual([])
    expect(calls.ran).toEqual([])
  })

  test('does not count git commands that run after the push', async ($, on) => {
    const calls = world(on, { prs: [OPEN_PR], model: OK })
    const r = await $.tool.call({ tool: 'Bash', command: 'git push && git checkout main' })
    expect(r.deny).toBe(undefined)
    expect(calls.model).toBe(1)
  })

  test('checks a push whose output is redirected', async ($, on) => {
    const calls = world(on, { prs: [OPEN_PR], model: DRIFT })
    const r = await $.tool.call({ tool: 'Bash', command: 'git push 2>&1 | tail -1' })
    expect(r.deny).toContain('the push was blocked')
    expect(calls.ran).toEqual([])
  })

  test('checks every push in the command, not only the first one', async ($, on) => {
    const calls = world(on, { prs: [OPEN_PR], model: DRIFT })
    const r = await $.tool.call({ tool: 'Bash', command: 'git push -u origin new && git push origin fix/foo' })
    expect(r.deny).toContain('the push was blocked')
    expect(calls.gh.length).toBe(1)
    expect(calls.ran).toEqual([])
  })

  test('asks Claude to split the command when a later push comes after an amend', async ($, on) => {
    const calls = world(on, { prs: [OPEN_PR], model: OK })
    const r = await $.tool.call({ tool: 'Bash', command: 'git push origin fix/foo; git commit --amend --no-edit; git push -f origin fix/foo' })
    expect(r.deny).toContain('runs git commit before git push')
    expect(calls.ran).toEqual([])
  })

  test('checks a push that comes after a push it does not check', async ($, on) => {
    const calls = world(on, { prs: [OPEN_PR], model: DRIFT })
    const r = await $.tool.call({ tool: 'Bash', command: 'git push origin --delete old && git push origin fix/foo' })
    expect(r.deny).toContain('the push was blocked')
    expect(calls.ran).toEqual([])
  })
})

describe('parsePrCreate', () => {
  test('reads --base and --head only from the gh pr create part', async () => {
    expect(parsePrCreate('gh pr create --base develop --fill')).toEqual({ cds: [], base: 'develop', head: undefined })
    expect(parsePrCreate('gh pr create --base=release/1.0 -H feat')).toEqual({ cds: [], base: 'release/1.0', head: 'feat' })
    expect(parsePrCreate("gh pr create -B 'main'")).toEqual({ cds: [], base: 'main', head: undefined })
    expect(parsePrCreate('git checkout -B x && gh pr create --body "use --base y"')).toEqual({ cds: [], base: undefined, head: undefined, mover: 'git checkout' })
    expect(parsePrCreate('cd a && cd b; GH_HOST=x gh pr create')).toEqual({ cds: ['a', 'b'], base: undefined, head: undefined })
  })

  test('reads flags after a $(cat <<EOF ...) body that holds a double quote', async () => {
    const command = `gh pr create --title "t" --body "$(cat <<'EOF'\n画面は 27" 以上を想定 (例)\nEOF\n)" --base develop`
    expect(parsePrCreate(command)).toEqual({ cds: [], base: 'develop', head: undefined })
    const unquoted = `gh pr create --body $(cat <<'EOF'\n27" --base wrong\nEOF\n) -B develop`
    expect(parsePrCreate(unquoted)).toEqual({ cds: [], base: 'develop', head: undefined })
    expect(parsePrCreate('gh pr create --body "`date` \\"x\\"" --base develop')).toEqual({ cds: [], base: 'develop', head: undefined })
  })

  test('finds gh pr create run inside $(...) or backticks', async () => {
    expect(parsePrCreate('PR_URL=$(gh pr create --fill --base develop) && echo "$PR_URL"')).toEqual({ cds: [], base: 'develop', head: undefined })
    expect(parsePrCreate('echo "created: $(gh pr create --fill)"')).toEqual({ cds: [], base: undefined, head: undefined })
    expect(parsePrCreate('url=`gh pr create --fill -B develop`')).toEqual({ cds: [], base: 'develop', head: undefined })
    expect(parsePrCreate('gh pr view "$(gh pr create --fill)" --web')).toEqual({ cds: [], base: undefined, head: undefined })
  })

  test('does not let a cd inside $(...) or backticks move the outer gh pr create', async () => {
    expect(parsePrCreate('OTHER=$(cd ../other-repo && git rev-parse HEAD) && gh pr create --fill')).toEqual({ cds: [], base: undefined, head: undefined })
    expect(parsePrCreate('gh pr create --fill --body "$(cd ../notes && cat pr.md)"')).toEqual({ cds: [], base: undefined, head: undefined })
    expect(parsePrCreate('x=`cd ../a`; cd b && gh pr create')).toEqual({ cds: ['b'], base: undefined, head: undefined })
  })

  test('applies outer and inner cd to gh pr create run inside $(...)', async () => {
    expect(parsePrCreate('cd a && url=$(cd b && gh pr create --fill)')).toEqual({ cds: ['a', 'b'], base: undefined, head: undefined })
  })

  test('does not find gh pr create in a heredoc body inside $(...)', async () => {
    expect(parsePrCreate(`echo --body "$(cat <<'EOF'\ngh pr create --base x\nEOF\n)"`)).toBe(undefined)
    expect(parsePrCreate(`gh pr view --body "$(cat <<'EOF'\ngh pr create --base x\nEOF\n)"`)).toBe(undefined)
  })

  test('finds gh pr create behind env, command, time, nohup and exec', async () => {
    for (const prefix of ['env GH_HOST=x', 'env -i -u FOO --', 'command', 'time -p', 'nohup', 'exec', 'A=1 env B=2 time']) {
      expect(parsePrCreate(`${prefix} gh pr create --fill`)).toEqual({ cds: [], base: undefined, head: undefined })
    }
  })

  test('does not read the values of other flags as --base or --head', async () => {
    expect(parsePrCreate('gh pr create --title "-Hotfix" --fill')).toEqual({ cds: [], base: undefined, head: undefined })
    expect(parsePrCreate('gh pr create -b "-Bump deps" -t -h')).toEqual({ cds: [], base: undefined, head: undefined })
    expect(parsePrCreate('gh pr create -dBmain -Hfeat')).toEqual({ cds: [], base: 'main', head: 'feat' })
    expect(parsePrCreate('gh pr create -B=main --head=feat')).toEqual({ cds: [], base: 'main', head: 'feat' })
  })

  test('returns nothing when gh pr create is not run', async () => {
    expect(parsePrCreate('echo "gh pr create"')).toBe(undefined)
    expect(parsePrCreate('gh pr create --help')).toBe(undefined)
    expect(parsePrCreate('gh pr view 5')).toBe(undefined)
  })
})

describe('parsePush', () => {
  test('reads the refspecs after the remote', async () => {
    expect(parsePush('git push')).toEqual([{ cds: [], refs: [] }])
    expect(parsePush('git push -u origin fix/foo')).toEqual([{ cds: [], remote: 'origin', refs: [{ src: 'fix/foo' }] }])
    expect(parsePush('git push origin HEAD:fix/foo +a:b')).toEqual([{ cds: [], remote: 'origin', refs: [{ src: 'HEAD', dst: 'fix/foo' }, { src: '+a', dst: 'b' }] }])
    expect(parsePush('git push -o ci.skip origin x')).toEqual([{ cds: [], remote: 'origin', refs: [{ src: 'x' }] }])
    expect(parsePush('git push --repo=fork')).toEqual([{ cds: [], remote: 'fork', refs: [] }])
    expect(parsePush('git push --tags origin main')).toEqual([{ cds: [], remote: 'origin', refs: [{ src: 'main' }] }])
  })

  test('does not take redirections as the remote or refspecs', async () => {
    expect(parsePush('git push 2>&1 | tail -3')).toEqual([{ cds: [], refs: [] }])
    expect(parsePush('git push -q origin fix/foo >/dev/null 2>&1')).toEqual([{ cds: [], remote: 'origin', refs: [{ src: 'fix/foo' }] }])
  })

  test('applies cd and the git options that change the place', async () => {
    expect(parsePush('cd a && git -C b -c x=y push')).toEqual([{ cds: ['a', 'b'], refs: [] }])
    expect(parsePush('git --work-tree=/other --namespace n push')).toEqual([{ cds: [], refs: [] }])
    expect(parsePush('git --git-dir .git push')).toEqual([{ cds: [], refs: [] }])
    expect(parsePush('git --git-dir=../repo/.git push')).toEqual([{ cds: ['../repo'], refs: [] }])
    expect(parsePush('git --git-dir=/srv/bare.git push')).toEqual([])
  })

  test('returns nothing for pushes that are not checked', async () => {
    for (const command of ['git push --delete origin x', 'git push -d origin x', 'git push --dry-run', 'git push -n', 'git push --tags', 'git push --all', 'git push --mirror', 'git push -h']) {
      expect(parsePush(command)).toEqual([])
    }
  })

  test('records the first git command that is not read-only before each push', async () => {
    expect(parsePush('git commit -m "x" && git -C . push')[0]?.mover).toBe('git commit')
    expect(parsePush('git fetch && git status && git diff && git push')[0]?.mover).toBe(undefined)
    expect(parsePush('git push && git commit -m x')[0]?.mover).toBe(undefined)
    expect(parsePush('echo "$(git commit -am wip)" && git push')[0]?.mover).toBe('git commit')
    expect(parsePush('git branch -f feature abc && git push origin feature')[0]?.mover).toBe('git branch')
    expect(parsePush('gh pr checkout 3 && git push')[0]?.mover).toBe('gh pr checkout')
  })

  test('returns every push in the command, each with the mover before it', async () => {
    expect(parsePush('git push origin a; git commit --amend; git push -f origin a')).toEqual([
      { cds: [], remote: 'origin', refs: [{ src: 'a' }] },
      { cds: [], remote: 'origin', refs: [{ src: 'a' }], mover: 'git commit' },
    ])
    expect(parsePush('git push origin --delete old && git push origin x')).toEqual([{ cds: [], remote: 'origin', refs: [{ src: 'x' }] }])
  })

  test('ignores git push inside quotes and other git commands', async () => {
    expect(parsePush('git commit -m "then git push"')).toEqual([])
    expect(parsePush('git pull')).toEqual([])
  })
})

describe('repoOf', () => {
  test('reads owner/name from SSH and HTTPS remote URLs', async () => {
    expect(repoOf('git@github.com:Owner/Repo.git')).toBe('owner/repo')
    expect(repoOf('https://github.com/owner/repo')).toBe('owner/repo')
    expect(repoOf('ssh://git@github.com/owner/repo.git/')).toBe('owner/repo')
    expect(repoOf('repo')).toBe(undefined)
  })
})

describe('hostOf', () => {
  test('reads the host from URLs, the SSH form and HOST/OWNER/REPO', async () => {
    expect(hostOf('https://GitHub.com/o/r/')).toBe('github.com')
    expect(hostOf('ssh://git@ghe.example:2222/o/r.git')).toBe('ghe.example')
    expect(hostOf('git@ghe.example:o/r.git')).toBe('ghe.example')
    expect(hostOf('ghe.example/o/r')).toBe('ghe.example')
    expect(hostOf('https://github.com@evil.example/o/r')).toBe('evil.example')
  })

  test('returns undefined for OWNER/REPO, local paths and other shapes', async () => {
    expect(hostOf('o/r')).toBe(undefined)
    expect(hostOf('/srv/git/o/r.git')).toBe(undefined)
    expect(hostOf('file:///srv/git/o/r.git')).toBe(undefined)
    expect(hostOf('https://evil.example/github.com/o/r')).toBe(undefined)
  })
})

describe('ghRepoFlag', () => {
  test('passes OWNER/REPO as is, and turns github.com forms into github.com/OWNER/REPO', async () => {
    expect(ghRepoFlag('o/r')).toBe('o/r')
    expect(ghRepoFlag('github.com/o/r')).toBe('github.com/o/r')
    expect(ghRepoFlag('https://github.com/O/R.git')).toBe('github.com/o/r')
    expect(ghRepoFlag('git@github.com:o/r.git')).toBe('github.com/o/r')
  })

  test('does not pass other hosts or values that are not repositories', async () => {
    expect(ghRepoFlag('ghe.example/o/r')).toBe(undefined)
    expect(ghRepoFlag('https://github.com@evil.example/o/r')).toBe(undefined)
    expect(ghRepoFlag('https://evil.example/github.com/o/r')).toBe(undefined)
    expect(ghRepoFlag('--web')).toBe(undefined)
    expect(ghRepoFlag('-o/r')).toBe(undefined)
  })
})

describe('splitCommand', () => {
  test('splits on operators and keeps quoted text as one word', async () => {
    expect(wordsOf(`a "b c" 'd' && e | f; g\nh # i`)).toEqual([['a', 'b c', 'd'], ['e'], ['f'], ['g'], ['h']])
  })

  test('skips heredoc bodies', async () => {
    expect(wordsOf('cat <<-EOF > x\n\tgh pr create\n\tEOF\nnext')).toEqual([['cat'], ['next']])
  })

  test('drops redirections and their targets', async () => {
    expect(wordsOf('git push 2>&1 | tail -1')).toEqual([['git', 'push'], ['tail', '-1']])
    expect(wordsOf('git push origin x > /tmp/log 2>> err &> all < in')).toEqual([['git', 'push', 'origin', 'x']])
    expect(wordsOf('echo a>b c')).toEqual([['echo', 'a', 'c']])
    expect(wordsOf('git push origin >& log; echo x >&2; echo y >&-')).toEqual([['git', 'push', 'origin'], ['echo', 'x'], ['echo', 'y']])
  })
})

describe('joinDir', () => {
  test('joins a relative path and keeps a POSIX absolute path', async () => {
    expect(joinDir('/repo', '../other', false)).toBe('/repo/../other')
    expect(joinDir('/repo', '/d/works', false)).toBe('/d/works')
    expect(joinDir('/repo', 'D:', false)).toBe('/repo/D:')
  })

  test('treats drive paths as absolute on Windows, with / as the separator', async () => {
    expect(joinDir('D:\\works\\a', 'E:/b', true)).toBe('E:/b')
    expect(joinDir('D:\\works\\a', 'E:\\b', true)).toBe('E:/b')
    expect(joinDir('D:\\works\\a', 'E:', true)).toBe('E:/')
    expect(joinDir('D:\\works\\a', 'E:b', true)).toBe('E:b')
    expect(joinDir('D:\\works\\a', 'sub', true)).toBe('D:/works/a/sub')
    expect(joinDir('D:\\', 'sub', true)).toBe('D:/sub')
  })

  test('turns Git Bash /d/... and Cygwin /cygdrive/d/... into drive paths on Windows', async () => {
    expect(joinDir('C:\\Users\\me', '/d/works/a', true)).toBe('D:/works/a')
    expect(joinDir('C:\\Users\\me', '/d', true)).toBe('D:/')
    expect(joinDir('C:\\Users\\me', '/cygdrive/d/works/a', true)).toBe('D:/works/a')
    expect(joinDir('C:\\Users\\me', '/usr/bin', true)).toBe('/usr/bin')
  })
})

describe('parseJson', () => {
  test('reads JSON with or without a code fence', async () => {
    expect(parseJson('{"status":"ok"}')).toEqual({ status: 'ok' })
    expect(parseJson('Here:\n```json\n["a.md"]\n```')).toEqual(['a.md'])
    expect(parseJson('no json here')).toBe(undefined)
  })
})

// 取り消し(signal の abort)はテストから起こせないので、見分け方はこの関数で確かめる
describe('abortReason', () => {
  const LIMIT = 10 * 60 * 1000

  test('says timed out when the call was not cancelled and used up the time limit', () => {
    expect(abortReason(false, LIMIT)).toBe('timed out after 10 minutes')
    expect(abortReason(false, LIMIT + 1)).toBe('timed out after 10 minutes')
  })

  test('says aborted when the call was cancelled, however long it took', () => {
    expect(abortReason(true, 0)).toBe('aborted')
    expect(abortReason(true, LIMIT)).toBe('aborted')
  })

  test('says aborted when the call ended before the time limit', () => {
    expect(abortReason(false, LIMIT - 1)).toBe('aborted')
  })

  test('says aborted when the time the call took is not known', () => {
    expect(abortReason(false, undefined)).toBe('aborted')
  })
})

describe('langOf', () => {
  test('reads the ways to write Japanese as Japanese, whatever the case and the spaces around it', () => {
    for (const v of ['japanese', 'Japanese', ' JAPANESE ', '日本語', 'ja', 'JA', 'jp', 'jpn', 'ja-JP', 'ja_jp', 'ja_JP.UTF-8', 'nihongo']) {
      expect(langOf(v)).toBe('ja')
    }
  })

  test('reads values that contain a way to write Japanese as Japanese', () => {
    for (const v of ['Japanese (日本語)', '日本語で', 'Japanese, please', 'in nihongo']) expect(langOf(v)).toBe('ja')
  })

  test('reads other languages, an empty value and a missing one as English', () => {
    for (const v of ['english', 'en', 'french', 'javanese', 'jamaican', 'jpx', '', undefined, null, 1]) expect(langOf(v)).toBe('en')
  })
})
