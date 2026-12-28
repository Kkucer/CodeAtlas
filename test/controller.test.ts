import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from '../src/parse'
import { Project } from '../src/project'
import { TestSources } from '../src/testing/sources'
import { current as id, harness, fromSource, source } from './testing-harness'

test('受限工作区仅进行本地生成和编辑，Python 与 AI 调用均被拒绝', async () => {
  const { controller, history, prompts, settings } = harness()
  settings.trusted = false
  settings.model = '[{"args":[-100]}]'
  await controller.handle({ id, action: 'open' })
  assert.equal(history.at(-1)?.data?.trusted, false)
  await controller.handle({ id, action: 'more', revision: 0 })
  assert.ok(history.at(-1)!.data!.samples.length > 12)
  for (const action of ['run', 'reference', 'ai']) {
    await controller.handle({ id, action, revision: 1 })
    assert.match(history.at(-1)!.error!, /受信任/)
  }
  assert.equal(prompts.length, 0)
  await assert.rejects(controller.runById(id), /受信任/)
  settings.trusted = true
  controller.refreshTrust()
  assert.equal(history.at(-1)?.data?.trusted, true)
  settings.dirty = true
  await assert.rejects(controller.runById(id), /请先保存/)
})

test('模型选择前无数据外发，无模型时可查看提示词，流式建议保留人工确认步骤', async () => {
  const { controller, history, prompts, settings, create } = harness()
  const ai = () => controller.handle({ id, action: 'ai', revision: 0 })
  await ai()
  assert.match(history.at(-1)!.prompt!, /def quote\(/)
  assert.doesNotMatch(history.at(-1)!.prompt!, /def quote_reference|Basket|checkout\.py/)
  settings.model = '[{"name":"半价","args":[5,0.5],"expected":{"value":2.5}}]'
  settings.cancelPick = true
  await ai()
  assert.equal(prompts.length, 0)
  settings.cancelPick = false
  await ai()
  assert.equal(prompts.length, 1)
  const last = history.at(-1)!.data!
  assert.equal(last.samples.at(-1)?.origin, 'AI')
  assert.equal(last.samples.at(-1)?.expected, undefined)
  assert.deepEqual(last.samples.at(-1)?.proposal, { value: 2.5 })
  await controller.handle({ id, action: 'proposal', index: last.samples.length - 1, revision: 1 })
  const fresh = create()
  await fresh.handle({ id, action: 'open' })
  assert.deepEqual(history.at(-1)?.data?.samples.at(-1)?.expected, { value: 2.5 })
  assert.deepEqual(history.at(-1)?.data?.results, [])
})

test('取消模型请求不会保存半截数据，也不会影响下一次测试', async () => {
  const { controller, history, settings, prompts } = harness()
  settings.model = '[{"args":[500]}]'
  settings.delay = 80
  const response = controller.handle({ id, action: 'ai', revision: 0 })
  await new Promise(r => setTimeout(r, 10))
  await controller.handle({ id, action: 'stop' })
  await response
  assert.equal(prompts.length, 1)
  assert.equal(history.at(-1)?.data?.revision, 0)
  assert.equal(history.at(-1)?.data?.job, undefined)
  assert.match(history.at(-1)?.data?.notice!, /已取消/)
  await controller.handle({ id, action: 'run', revision: 0, index: 1 })
  assert.equal(history.at(-1)?.data?.results[1]?.status, 'fail')
})

test('执行路径只能跳到报告中存在的行，源码变化清除旧报告和过期操作', async () => {
  const { controller, history, jumps, workspace } = harness()
  await controller.handle({ id, action: 'run', revision: 0, index: 1 })
  await controller.handle({ id, action: 'line', revision: 0, index: 1, line: 1 })
  assert.equal(jumps.length, 0)
  await controller.handle({ id, action: 'line', revision: 0, index: 1, line: 18 })
  assert.equal(jumps[0].line, 18)
  assert.equal(source.slice(jumps[0].from, jumps[0].to), 'rate = 0.9 if quantity > 10 else 1.0')
  await controller.handle({ id, action: 'run', revision: 0, index: 2 })
  await controller.handle({ id, action: 'line', revision: 0, index: 2, frame: 0 })
  assert.match(source.slice(jumps[1].from, jumps[1].to), /raise ValueError/)
  workspace.project = fromSource(source.replace('quantity > 10', 'quantity >= 10'))
  await controller.handle({ id, action: 'delete', revision: 0, index: 0 })
  assert.match(history.at(-1)!.error!, /已有变化/)
  assert.equal(history.at(-1)?.data?.results.length, 0)
  assert.equal(history.at(-1)?.data?.samples.length, 12)
  await assert.rejects(controller.runById(id), /磁盘/)
})

test('测试预览与另存为使用独立的 unittest，已有文件不会被覆盖', async t => {
  const { controller, history, settings, previews } = harness()
  const dir = mkdtempSync(join(tmpdir(), 'atlas-export-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  await controller.handle({ id, action: 'preview', revision: 0 })
  assert.match(previews[0], /class GeneratedTests\(unittest\.TestCase\)/)
  assert.match(previews[0], /@unittest.skip/)
  settings.saveTo = join(dir, 'test_quote.py')
  await controller.handle({ id, action: 'save', revision: 0 })
  const content = readFileSync(settings.saveTo, 'utf8')
  assert.match(content, /checkout\.py/)
  await controller.handle({ id, action: 'save', revision: 0 })
  assert.match(history.at(-1)!.error!, /文件已存在/)
  assert.equal(readFileSync(settings.saveTo, 'utf8'), content)
})

test('依赖变化清除旧报告，未关联文件不影响结果，循环导入不会重复扫描', () => {
  const file = (path: string, text: string) => parse({ uri: path, path, root: 'test', text })
  const a = file('a.py', 'from b import value\ndef f(): return value()\n')
  const b = file('b.py', 'from c import result\ndef value(): return result()\n')
  const c = file('c.py', 'import a\ndef result(): return 1\n')
  const d = file('d.py', 'def unrelated(): pass\n')
  const sources = new TestSources()
  const initial = sources.scope(new Project([a, b, c]), a.uri)
  assert.deepEqual([...initial.files], ['a.py', 'b.py', 'c.py'])
  assert.equal(sources.scope(new Project([a, b, c, d]), a.uri).version, initial.version)
  const changed = file('c.py', 'def result(): return 2\n')
  assert.notEqual(sources.scope(new Project([a, b, changed]), a.uri).version, initial.version)
  assert.notEqual(sources.scope(new Project([a, b]), a.uri).version, initial.version)
})
