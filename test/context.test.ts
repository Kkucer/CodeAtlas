import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { parse } from '../src/parse'
import { Project } from '../src/project'
import { exercise, explanationPrompt } from '../src/context/exercise'
import { facts } from '../src/context/facts'
import { capture, recent, relocate } from '../src/context/location'
import { readme } from '../src/context/readme'
import { emptyNotes, recap, signal, snapshot, RecordInput } from '../src/context/record'
import { completion, endpoint, recapPrompt } from '../src/context/api'
import { ContextModels } from '../src/context/models'
import { suiteFor } from '../src/testing/lab'
import type * as vscode from 'vscode'

const source = (text: string, path = 'sample.py') => parse({ path, uri: 'file:///demo/' + path, root: 'demo', text })
const stack = source(readFileSync('examples/exercise/stack.py', 'utf8'), 'stack.py')
const blank: RecordInput = { time: 100, edits: [], notes: emptyNotes(), readmes: [], diagnostics: [], tests: [], scan: '' }
test('题目说明与函数体状态相互独立，补齐最后一个方法后题目仍然可读', () => {
  const first = exercise(stack)!
  assert.match(first.goal, /栈/)
  assert.equal(first.parts.filter(t => t.state === 'stub').length, 1)
  assert.match(first.parts[2].description, /IndexError/)
  assert.equal(first.examples.length, 3)
  const solved = source(stack.text.replace('raise NotImplementedError', 'return self.pages.pop()'))
  const after = exercise(solved)!
  assert.equal(after.goal, first.goal)
  assert.ok(after.parts.every(f => f.state === 'written'))
  assert.doesNotMatch(explanationPrompt(after), /return self\.pages\.pop|self\.pages\.append/)
})
test('泛型容器可追踪到实例，优先队列的规则由题面决定', () => {
  const file = source('"""Exercise: implement a priority queue with a min-heap.\nSmaller numbers mean higher priority. Ties may be handled in any order.\nUse a list for a complete binary tree without sorting. Requires Python 3.12+."""\nclass Tasks[T]:\n    def peek(self) -> T:\n        """Return one item. IndexError if empty."""\n        return self.values[0]\nwork = Tasks[int]()\nprint(work.peek())')
  const p = new Project([file])
  assert.equal(p.hit(file.uri, file.text.indexOf('work.peek') + 6)?.symbol.name, 'peek')
  const question = exercise(file)!
  assert.match(question.goal, /最小堆.*优先队列/)
  assert.match(question.rules.join(''), /越小.*顺序不限.*完全二叉树.*不高于.*排序.*3.12/)
  assert.doesNotMatch(question.rules.join(''), /允许重复|数值越大/)
  assert.match(question.parts[0].description, /IndexError/)
})
test('识别中文注释、英文函数题面、已完成的单函数题和陌生任务', () => {
  const cn = exercise(source('# 题目：查找连续区间\n# 不得改变输入数组\ndef f(xs): return xs'))
  assert.match(cn!.goal, /查找连续区间/)
  assert.match(cn!.rules.join(''), /不得改变/)
  const english = exercise(source('def check(word:str)->bool:\n    """Given a word, return whether it is a palindrome. Ignore case."""\n    return True'))
  assert.match(english!.goal, /回文/)
  assert.match(english!.rules.join(''), /大小写/)
  const unfamiliar = exercise(source('"""Assignment 4: Implement a page dispatcher using the convention in section 4."""\ndef dispatch(page): return page'))!
  assert.ok(unfamiliar.needsAI)
  assert.match(unfamiliar.parts[0].description, /接收 page/)
})
test('普通模块、抽象方法和单独的占位符不误报题目', () => {
  for (const text of ['"""Utilities for parsing an XML response."""\ndef f(): pass',
    'def f(): raise NotImplementedError', 'class X:\n    @abstractmethod\n    def read(self): ...',
    'x = "Exercise: implement something"\n# TODO review later',
    'class Example:\n    def solve(self): return 1']) assert.equal(exercise(source(text)), undefined)
})
test('只统计真实的占位语句、注释和待核对的空返回，跳过嵌套定义', () => {
  const file = source('def f(x)->int:\n    """TODO raise NotImplementedError"""\n    # FIXME check nulls\n    if not x: return\n    def helper(): raise NotImplementedError()\n    return 1\ndef g(): ...\n@abstractmethod\ndef f2(): pass\ndef optional()->int|None: return\n# 待办：增加输入校验')
  const info = facts(file)
  assert.deepEqual(info.features.map(f => f.state), ['written', 'stub', 'stub', 'contract', 'written'])
  assert.deepEqual(info.features[0].emptyReturns, [4])
  assert.deepEqual(info.features[4].emptyReturns, [])
  assert.deepEqual(info.markers.map(m => [m.kind, m.text]), [['issue', 'check nulls'], ['todo', '增加输入校验']])
})
test('README 提取目标、需求和勾选结果，不把示例任务或配置凭据写入记录', () => {
  const data = readme('# Demo\n## 项目目标\n处理消息\n## 需求\n- 支持重试\n- [x] 建立连接\n- [ ] 支持取消\n~~~py\n- [ ] 示例\n~~~\npassword = xxxx\n## 安装\n运行脚本')
  assert.deepEqual(data, { goals: ['处理消息'], requirements: ['支持重试'], done: ['建立连接'], todo: ['支持取消'] })
})
test('恢复列和函数内位置，优先匹配原行，处理文件缩短、重名语句和 CRLF', () => {
  const file = source('def f():\r\n    ready()\r\n    take()\r\n    ready()\r\n')
  const at = capture(new Project([file]), file.uri, 4, 7)!
  assert.ok(at.mark)
  assert.doesNotMatch(JSON.stringify(at), /ready\(\)/)
  const changed = source('# intro\n' + file.text.replace('    take()', '    extra()\n    take()'))
  assert.equal(relocate(changed, at).line, 6)
  assert.equal(relocate(changed, at).column, 7)
  assert.equal(relocate(source('x'), at).column, 1)
  assert.equal(relocate(source(''), at).offset, 0)
  assert.equal(capture(new Project([]), file.uri, 1), undefined)
  let edits = recent([], { at, time: 1 })
  edits = recent(edits, { at: { ...at, line: 22 }, time: 2 })
  assert.equal(edits.length, 1)
  for (let i = 0; i < 30; i++)edits = recent(edits, { at: { ...at, name: 'f' + i }, time: i })
  assert.equal(edits.length, 12)
  assert.equal(edits[0].time, 29)
})
test('工作快照区分代码、勾选完成、问题和下一步，模型请求省略绝对路径和手动笔记', () => {
  const project = new Project([stack])
  const resume = capture(project, stack.uri, 22, 8)!
  const state = snapshot(project, {
    ...blank, resume, edits: [{ at: resume, time: 10 }],
    notes: { ...emptyNotes(), goal: '我的私有说明', issues: '私人问题' },
    readmes: [readme(readFileSync('examples/exercise/README.md', 'utf8'))]
  })
  assert.ok(state.goals.some(g => g.text.includes('栈')))
  assert.match(state.requirements[0].text, /重复/)
  assert.ok(state.variables.some(v => v.text === 'History.pages'))
  assert.equal(state.completed.length, 1)
  assert.ok(state.pending.some(t => t.text === 'History.pop'))
  assert.equal(state.written.length, 3)
  assert.match(state.issues[0].text, /私人问题/)
  assert.ok(state.next.length)
  assert.match(recap(state), /stack.py 第 22 行/)
  assert.doesNotMatch(recapPrompt(state), /file:\/\/|私有说明|私人问题|mark|self.pages.append/)
})
test('只保留测试计数，代码或依赖改动后撤销旧的通过或失败结论', () => {
  const app = source('from lib import double\ndef f(x:int)->int: return double(x)')
  const lib = source('def double(x): return x*2', 'lib.py')
  const p = new Project([app, lib])
  const suite = suiteFor(p, app.uri + '/f')
  suite.results = suite.samples.map(() => ({ status: 'pass', differences: [], stdout: 'SENSITIVE' }))
  const ok = signal(p, suite)!
  assert.ok(ok.passed > 0)
  assert.doesNotMatch(JSON.stringify(ok), /SENSITIVE/)
  assert.ok(snapshot(p, { ...blank, tests: [ok] }).completed.some(t => t.text === 'f'))
  suite.results[0] = { status: 'fail', differences: [] }
  const bad = signal(p, suite)!
  assert.ok(snapshot(p, { ...blank, tests: [bad] }).issues.some(i => i.text.includes('1 条测试')))
  const changed = new Project([app, source('def double(x): return x+1', 'lib.py')])
  assert.equal(snapshot(changed, { ...blank, tests: [bad] }).issues.length, 0)
  assert.equal(snapshot(changed, { ...blank, tests: [ok] }).completed.length, 0)
})
test('API 地址规范化，拒绝不安全地址、内嵌凭据和重定向', async () => {
  assert.equal(endpoint('https://example.org/v1/'), 'https://example.org/v1/chat/completions')
  assert.equal(endpoint('http://localhost:11434'), 'http://localhost:11434/v1/chat/completions')
  assert.equal(endpoint('http://127.0.0.1:8888/api/chat/completions'), 'http://127.0.0.1:8888/api/chat/completions')
  for (const url of ['file:///etc/passwd', 'https://x:y@example.org', 'http://example.org', 'https://example.org/?key=secret']) assert.equal(endpoint(url), undefined)
  const data = { url: 'https://example.org/v1', model: 'fake-model', key: 'private-token' }
  const result = await completion(data, '请用中文说明', new AbortController().signal, async (url, options) => {
    assert.equal(url, 'https://example.org/v1/chat/completions')
    assert.equal(options?.redirect, 'error')
    assert.equal(new Headers(options?.headers).get('Authorization'), 'Bearer private-token')
    const req = JSON.parse(String(options?.body))
    assert.equal(req.messages[0].content, '请用中文说明')
    assert.equal(req.model, 'fake-model')
    assert.doesNotMatch(JSON.stringify(req), /private-token/)
    return Response.json({ choices: [{ message: { content: '  说明  ' } }] })
  })
  assert.equal(result, '说明')
  await assert.rejects(completion(data, 'hi', new AbortController().signal, async () => new Response('private-token', { status: 403 })), /^Error: 模型服务返回 HTTP 403。请检查地址、模型名和访问权限。$/)
  await assert.rejects(completion(data, 'hi', new AbortController().signal, async () => new Response('x'.repeat(300000))), /过长/)
  await assert.rejects(completion(data, 'hi', new AbortController().signal, async () => Response.json({ choices: [] })), /未读到回复/)
})
test('模型按工作区授权自动调用，未授权、撤销、受限或取消时不发请求', async () => {
  let allowed: string | undefined
  let saved: string | undefined
  let requests = 0, config = async () => { }
  let picks = [0, 0]
  const fields = ['https://model.example.org/v1', 'test-model', 'key']
  const context = {
    workspaceState: { get: () => allowed, update: async (_: string, v: string) => { allowed = v } },
    secrets: { get: async () => saved, delete: async () => { saved = undefined }, store: async (_: string, v: string) => { saved = v } }
  }
  const api = {
    workspace: { isTrusted: true }, commands: { registerCommand: (_: string, fn: typeof config) => { config = fn; return { dispose() { } } } },
    window: { showQuickPick: async (items: unknown[]) => items[picks.shift()!], showInputBox: async () => fields.shift(), showInformationMessage: () => { }, showWarningMessage: assert.fail }
  }
  const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() { } }) } as unknown as vscode.CancellationToken
  const service = new ContextModels(context as unknown as vscode.ExtensionContext, api as unknown as typeof vscode, async () => {
    requests++
    return Response.json({ choices: [{ message: { content: '中文题意' } }] })
  })
  await config()
  assert.ok(service.automatic)
  assert.ok(allowed && !allowed.includes('key'))
  assert.equal(await service.run('题面', 'exercise', true, token), '中文题意')
  allowed = 'different-workspace'
  assert.equal(await service.run('题面', 'exercise', true, token), undefined)
  assert.equal(await service.run('项目摘要', 'journal', false, token), '中文题意')
  api.workspace.isTrusted = false
  assert.equal(await service.run('题面', 'exercise', false, token), undefined)
  api.workspace.isTrusted = true
  assert.equal(await service.run('题面', 'exercise', false, { ...token, isCancellationRequested: true }), undefined)
  picks = [2]
  await config()
  assert.equal(saved, undefined)
  assert.equal(allowed, undefined)
  assert.equal(requests, 2)
  service.dispose()
})
