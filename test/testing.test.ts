import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { parse } from '../src/parse'
import { Project } from '../src/project'
import { generate, maxCases, Sample, validateSample } from '../src/testing/cases'
import { testable } from '../src/model'
import { boundaryPrompt, collectSuggestions, parseSuggestions } from '../src/testing/ai'
import { addSamples, confirmExpected, recordResult, saveSample, suiteFor } from '../src/testing/lab'
import { evaluate, runCase, testCode } from '../src/testing/runner'

const python = process.env.TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
const resources = resolve('resources')
const support = readFileSync(join(resources, 'support.py'), 'utf8')
const checkout = resolve('examples/testing/checkout.py')
const options = { file: checkout, python, resources, timeout: 5000 }

function model(text: string) {
  return new Project([parse({ text, path: 'subject.py', root: 'test', uri: 'subject.py' })])
}
const project = model(readFileSync(checkout, 'utf8'))
const id = 'subject.py/quote'
const sample = (obj: object) => validateSample(obj, '手动', false)
const clean = <T>(data: T): T => JSON.parse(JSON.stringify(data))
function fixture(t: test.TestContext, text: string) {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pkg = join(dir, '商品')
  mkdirSync(pkg)
  writeFileSync(join(pkg, '__init__.py'), '')
  writeFileSync(join(pkg, 'tools.py'), 'N = 2\n')
  const file = join(pkg, 'subject.py')
  writeFileSync(file, text)
  const project = model(text)
  return { dir, file, project, runOptions: { ...options, file } }
}

test('优先提取文档中的返回值和异常，再生成临界值与默认参数组合', () => {
  const { samples } = suiteFor(project, id)
  assert.deepEqual(clean(samples[1].expected), { value: { items: 10, payment: { total: 90 } } })
  assert.deepEqual(samples[2].expected, { raises: 'ValueError' })
  assert.deepEqual(samples.slice(0, 3).map(s => s.origin), ['文档', '文档', '文档'])
  assert.ok(samples.slice(3).every(s => !s.expected))
  for (const v of [9, 10, 11]) assert.ok(samples.some(s => s.args[0] === v))
  assert.ok(samples.some(s => s.name === '使用默认参数' && s.args.length === 1))
  assert.ok(generate(project, project.symbols.get(id)!, true).length > samples.length)
  const basket = suiteFor(project, 'subject.py/Basket/total')
  assert.deepEqual(basket.samples[0].initArgs, [6])
  assert.deepEqual(basket.samples[0].args, [3])
  assert.deepEqual(basket.samples[0].expected, { value: 18 })
  assert.match(basket.target.constructorSignature!, /unit_price/)
  assert.equal(testable(project.symbols.get('subject.py/Basket/__init__')!), false)
})

test('文档解析只接受字面量，支持负数、布尔值、None 和关键词参数', () => {
  const p = model([
    'def f(s: str, *, n: int):', '    """',
    "    >>> f('中文', n=-2)", '    [False, None, 0]',
    "    >>> f('x', n=1)", '    None',
    "    >>> f(get_data(), n=0)", '    3',
    "    >>> f('y', n=2)", '    dangerous()',
    "    >>> other('s')", '    99', '    """', '    return s'
  ].join('\n'))
  const suite = suiteFor(p, 'subject.py/f')
  const docs = suite.samples.filter(s => s.origin === '文档')
  assert.equal(docs.length, 2)
  assert.deepEqual(clean(docs[0].kwargs), { n: -2 })
  assert.deepEqual(docs[0].expected, { value: [false, null, 0] })
  assert.deepEqual(docs[1].expected, { value: null })
  assert.ok(suite.samples.some(s => s.args[0] === '' && typeof s.kwargs?.n === 'number'))
})

test('AI 提示词只含限定范围源码，流式 JSON 结果去重，未经确认不参与判断', async () => {
  const suite = suiteFor(project, id, [])
  const prompt = boundaryPrompt(suite.target, 'x'.repeat(6000) + 'OMITTED')
  assert.doesNotMatch(prompt, /OMITTED|subject\.py/)
  const fence = String.fromCharCode(96).repeat(3)
  const data = JSON.stringify([
    { name: '多关键字', args: [3], kwargs: { x: 1, y: 2 }, expected: { value: false } },
    { name: '重复', args: [3], kwargs: { y: 2, x: 1 } },
    { name: '错误', args: [-5], expected: { raises: 'ValueError' } }
  ])
  async function* chunks() {
    yield fence + 'json\n' + data.slice(0, 20)
    yield data.slice(20) + '\n' + fence
  }
  const result = await collectSuggestions(chunks(), suite.target, () => false)
  assert.equal(result.length, 2)
  assert.deepEqual(await collectSuggestions(chunks(), suite.target, () => true), [])
  assert.equal(result[0].expected, undefined)
  assert.deepEqual(result[0].proposal, { value: false })
  addSamples(suite, result)
  recordResult(suite, 0, { actual: { value: 0 } })
  assert.equal(suite.results[0]?.status, 'observed')
  confirmExpected(suite, 0, 'proposal')
  assert.equal(suite.results[0]?.status, 'fail')
  assert.equal(suite.results[0]?.differences[0].reason, '类型不同')
  assert.throws(() => confirmExpected(suite, 0, 'actual'))
  assert.equal(suite.samples[0].source, '已确认')
})

test('拒绝非 JSON、代码字段、无法比较的数字、过深或过大的 AI 输入', async () => {
  const { target } = suiteFor(project, id)
  for (const text of ['print(1)', '{}', '[]', '[{"args":[],"code":"print(1)"}]',
    '[{"args":["ok"],"expected":{"raises":"Error()"}}]', '[{"args":[1e100]}]',
    '[{"args":[],"initArgs":[]}]', '[{"args":[],"kwargs":true}]',
    '[{"args":[],"expected":{"value":0,"raises":"ValueError"}}]',
    JSON.stringify(Array(21).fill({ args: [] })), JSON.stringify([{ args: ['X'.repeat(17000)] }])]) {
    assert.throws(() => parseSuggestions(text, target), text.slice(0, 80))
  }
  let nested: unknown[] = []
  for (let i = 0; i < 30; i++) nested = [nested]
  assert.throws(() => sample({ args: nested }))
  async function* long() { yield 'x'.repeat(65537) }
  await assert.rejects(collectSuggestions(long(), target, () => false), /超过限制/)
  assert.equal(parseSuggestions('[{"args":[1],"expected":{"value":null}}]', target, '导入')[0].origin, '导入')
})

test('对比对象、数组、字符串与异常，保留缺少字段与 null 的区别，最多 32 个差异', () => {
  const check = sample({ args: [], expected: { value: { '订单 1': [true, '🍎梨', null], more: 1 } } })
  const result = evaluate(check, { actual: { value: { '订单 1': [1, '🍎桃'], extra: null } } })
  assert.deepEqual(result.differences.map(d => d.path), ['$["订单 1"][0]', '$["订单 1"][1]', '$["订单 1"][2]', '$.more', '$.extra'])
  assert.match(result.differences[1].reason, /第 2 个字符/)
  assert.equal(result.differences[2].expected, null)
  assert.equal(result.differences[2].actual, undefined)
  assert.equal(result.differences[4].actual, null)
  assert.equal(evaluate(check, { actual: { value: { more: 1, '订单 1': [true, '🍎梨', null] } } }).status, 'pass')
  assert.equal(evaluate(sample({ args: [], expected: { value: [] } }), { actual: { value: Array(100).fill(false) } }).differences.length, 32)
  const throws = sample({ args: [], expected: { raises: 'ValueError' } })
  assert.equal(evaluate(throws, { actual: { raises: 'ValueError' } }).status, 'pass')
  assert.equal(evaluate(throws, { actual: { raises: 'KeyError' } }).status, 'fail')
  assert.equal(evaluate(throws, { actual: { value: null } }).status, 'fail')
  assert.equal(evaluate(throws, { problem: 'ValueError', phase: 'import' }).status, 'error')
})

test('手动更正预期立即重新比较，改变输入清空旧报告，快照必须显式确认', () => {
  const suite = suiteFor(project, id, [])
  saveSample(suite, { args: [0] })
  recordResult(suite, 0, { actual: { value: 0 } })
  assert.equal(suite.results[0]?.status, 'observed')
  saveSample(suite, { args: [0], expected: { value: 1 } }, 0)
  assert.equal(suite.results[0]?.status, 'fail')
  saveSample(suite, { args: [0], expected: { value: 0 } }, 0)
  assert.equal(suite.results[0]?.status, 'pass')
  saveSample(suite, { args: [1] }, 0)
  assert.equal(suite.results[0], null)
  assert.throws(() => confirmExpected(suite, 0, 'actual'))
  recordResult(suite, 0, { actual: { value: null } })
  confirmExpected(suite, 0, 'actual')
  assert.deepEqual(suite.samples[0].expected, { value: null })
  assert.equal(suite.samples[0].source, '快照')
  const restored = suiteFor(project, id, clean(suite.samples))
  assert.deepEqual(restored.samples, clean(suite.samples))
  assert.equal(restored.results.length, 0)
  for (let i = 1; i < maxCases; i++) saveSample(suite, { args: [i + 1] })
  assert.throws(() => saveSample(suite, { args: [888] }), /上限/)
})

test('参考实现仅填缺失预期，自动重新对比已有的观测结果', async () => {
  const suite = suiteFor(project, id, [sample({ args: [10] })])
  const ref = suiteFor(project, 'subject.py/quote_reference').target
  recordResult(suite, 0, await runCase(suite.target, suite.samples[0], options))
  assert.equal(suite.results[0]?.status, 'observed')
  recordResult(suite, 0, await runCase(ref, suite.samples[0], options), true)
  assert.equal(suite.results[0]?.status, 'fail')
  assert.equal(suite.samples[0].source, '参考')
  recordResult(suite, 0, { actual: { value: 0 } }, true)
  assert.deepEqual(suite.samples[0].expected, { value: { items: 10, payment: { total: 90 } } })
  assert.throws(() => recordResult(suite, 0, { problem: '超时' }, true))
})

test('实跑折扣练习，定位错误字段、赋值和异常源码行，允许关闭局部变量记录', async () => {
  const { target, samples } = suiteFor(project, id)
  const reports = await Promise.all(samples.slice(0, 3).map(s => runCase(target, s, options)))
  assert.deepEqual(reports.map((r, i) => evaluate(samples[i], r).status), ['pass', 'fail', 'pass'])
  assert.deepEqual(evaluate(samples[1], reports[1]).differences, [{ path: '$.payment.total', expected: 90, actual: 100, reason: '值不同' }])
  assert.deepEqual(reports[1].trace, [16, 18, 19, 20])
  assert.deepEqual(reports[1].changes?.[1], ['rate = 1.0'])
  assert.equal(reports[1].returned, 20)
  assert.equal(reports[2].frames?.at(-1)?.line, 17)
  assert.equal(reports[2].message, '数量必须为正')
  const hidden = await runCase(target, samples[1], { ...options, showLocals: false })
  assert.deepEqual(hidden.changes, {})
  const basket = suiteFor(project, 'subject.py/Basket/total')
  assert.equal(evaluate(basket.samples[0], await runCase(basket.target, basket.samples[0], options)).status, 'pass')
})

test('真实包的相对导入、构造参数、静态和类方法、异步函数与生成器', async t => {
  const { project: p, runOptions } = fixture(t, [
    'from .tools import N', 'class C:',
    '    def __init__(self, *, value: int): self.value = value',
    '    def plus(self, fn: int): return self.value + fn',
    '    @staticmethod', '    def echo(n: int, /, *, count: int=3): return n*count',
    '    @classmethod', '    def name(cls, *, prefix: str): return prefix+cls.__name__',
    'async def double(x: int): return N * x',
    'def gen(x: int): yield x',
    'async def stream(x: int): yield x',
    'def noisy():', '    print("中文" * 3000)', '    return (1,2)'
  ].join('\n'))
  const cases: [string, unknown][] = [['C/echo', 3], ['C/name', 'abcC'], ['C/plus', 2], ['double', 2], ['gen', [1]], ['stream', [1]], ['noisy', [1, 2]]]
  for (const [name, expected] of cases) {
    const { target, samples } = suiteFor(p, 'subject.py/' + name)
    const input = samples[0]
    if (name === 'C/plus') { input.kwargs = { fn: input.args[0] }; input.args = [] }
    const result = await runCase(target, input, runOptions)
    assert.deepEqual(result.actual, { value: expected }, name + ' ' + JSON.stringify(result).slice(0, 200))
    if (name === 'noisy') assert.equal(result.stdout?.length, 4096)
  }
})

test('导入错误和构造失败不会误判为预期异常，限制输出和运行轨迹', async t => {
  const { project: p, runOptions, file } = fixture(t, [
    'class C:', '    def __init__(self): raise ValueError("setup")', '    def f(self): pass',
    'def nan(): return float("nan")', 'def large(): return "x"*70000',
    'def repeat():', '    password=123', '    count=0', '    for i in range(50):', '        count += i', '    return count'
  ].join('\n'))
  const input = sample({ args: [], expected: { raises: 'ValueError' } })
  const run = (name: string) => runCase(suiteFor(p, 'subject.py/' + name).target, input, runOptions)
  const setup = await run('C/f')
  assert.equal(setup.phase, 'setup')
  assert.equal(evaluate(input, setup).status, 'error')
  assert.equal((await run('nan')).phase, 'result')
  assert.match((await run('large')).message!, /过大/)
  const repeat = await run('repeat')
  assert.equal(repeat.truncated, true)
  assert.equal(repeat.trace?.length, 80)
  assert.doesNotMatch(JSON.stringify(repeat.changes), /password/)
  writeFileSync(file, 'raise ValueError("import")\n')
  const load = await run('repeat')
  assert.equal(load.phase, 'import')
  assert.equal(evaluate(input, load).status, 'error')
})

test('超时、主动取消和无效解释器都能结束任务', async t => {
  const { project: p, runOptions } = fixture(t, 'def wait():\n    while True: pass\n')
  const { target, samples } = suiteFor(p, 'subject.py/wait')
  const timed = await runCase(target, samples[0], { ...runOptions, timeout: 250 })
  assert.match(timed.problem!, /超时/)
  const cancel = new AbortController()
  const result = runCase(target, samples[0], { ...runOptions, signal: cancel.signal })
  setTimeout(() => cancel.abort(), 100)
  assert.equal((await result).problem, '已停止')
  const failed = await runCase(target, samples[0], { ...runOptions, python: join(runOptions.file, 'missing') })
  assert.match(failed.problem!, /无法启动 Python/)
})

test('导出的 unittest 可以独立运行并识别通过、跳过、失败与预期异常', async t => {
  const { project: p, dir, file } = fixture(t, [
    'from .tools import N', 'def f(value):', '    if value is None: raise ValueError("empty")', '    return value'
  ].join('\n'))
  const { target } = suiteFor(p, 'subject.py/f')
  const literal = 'quote"\\n\n中文\\path'
  const inputs: Sample[] = [
    sample({ args: [literal], expected: { value: literal }, name: '"\\n# 仅数据' }),
    sample({ args: [null], expected: { raises: 'ValueError' } }),
    sample({ args: [false], expected: { value: false } }),
    sample({ args: [3] }),
    sample({ args: [{ n: [true] }], expected: { value: { n: [1] } } })
  ]
  const dest = join(dir, 'test_f.py')
  const run = (samples: Sample[]) => {
    writeFileSync(dest, testCode(target, samples, file, dest, support))
    return spawnSync(python, ['-I', '-B', dest], { encoding: 'utf8', timeout: 5000 })
  }
  const passing = run(inputs.slice(0, 4))
  assert.equal(passing.status, 0, passing.stderr)
  assert.match(passing.stderr, /OK \(skipped=1\)/)
  const failing = run(inputs)
  assert.equal(failing.status, 1, failing.stderr)
  assert.match(failing.stderr, /FAILED \(failures=1, skipped=1\)/)
})

test('相同输入可以获得新建议，没有重复用例，不会覆盖确认的预期', () => {
  const suite = suiteFor(project, id, [sample({ args: [1] }), sample({ args: [2], expected: { value: 4 } })])
  addSamples(suite, parseSuggestions('[{"args":[1],"expected":{"value":0}},{"args":[2],"expected":{"value":5}}]', suite.target))
  assert.equal(suite.samples.length, 2)
  assert.equal(suite.samples[0].proposalSource, 'AI')
  assert.deepEqual(suite.samples[0].proposal, { value: 0 })
  assert.equal(suite.samples[0].expected, undefined)
  assert.equal(suite.samples[1].proposal, undefined)
  assert.deepEqual(suite.samples[1].expected, { value: 4 })
  confirmExpected(suite, 0, 'proposal')
  assert.equal(suite.samples[0].proposalSource, undefined)
})

test('属性不作为测试入口，签名不匹配不能冒充函数体内的异常', async t => {
  const { project: p, runOptions } = fixture(t, [
    'class Store:', '    @property', '    def amount(self): return 8',
    'def add(value): raise TypeError("bad value")'
  ].join('\n'))
  assert.equal(testable(p.symbols.get('subject.py/Store/amount')!), false)
  const target = suiteFor(p, 'subject.py/add').target
  const broken = sample({ args: [], expected: { raises: 'TypeError' } })
  const report = await runCase(target, broken, runOptions)
  assert.equal(report.phase, 'setup')
  assert.equal(evaluate(broken, report).status, 'error')
  const valid = sample({ args: [0], expected: { raises: 'TypeError' } })
  assert.equal(evaluate(valid, await runCase(target, valid, runOptions)).status, 'pass')
})

test('本地生成器覆盖字符串与列表的长度阈值、哨兵值和可变参数', async t => {
  const { project: p, runOptions } = fixture(t, [
    'from typing import Optional, List',
    'def valid(text: str, values: List[int]):',
    '    if len(text) < 8 or len(values) >= 5: return False',
    '    return text != "admin"',
    'def many(x: int, *args: int, flag: bool=True, **kw: int):',
    '    return [x, list(args), flag, kw]',
    'def optional(n: Optional[int]): return n',
    'def huge(text: str): return len(text) == 1000000000'
  ].join('\n'))
  const valid = suiteFor(p, 'subject.py/valid')
  for (const length of [7, 8, 9]) assert.ok(valid.samples.some(s => String(s.args[0]).length === length))
  for (const length of [4, 5, 6]) assert.ok(valid.samples.some(s => Array.isArray(s.args[1]) && s.args[1].length === length))
  assert.ok(valid.samples.some(s => s.args[0] === 'admin'))
  const many = suiteFor(p, 'subject.py/many')
  const variadic = many.samples.find(s => s.args.length === 3)!
  const keyed = many.samples.find(s => s.kwargs?.extra === 1)!
  assert.deepEqual((await runCase(many.target, variadic, runOptions)).actual, { value: [1, [1, 1], true, {}] })
  assert.deepEqual((await runCase(many.target, keyed, runOptions)).actual, { value: [1, [], true, { extra: 1 }] })
  assert.ok(suiteFor(p, 'subject.py/optional').samples.some(s => s.args[0] === null))
  assert.ok(suiteFor(p, 'subject.py/huge').samples.every(s => String(s.args[0]).length <= 256))
})

test('练习修正后，原文档测试和保存的独立 Python 文件都由失败变为通过', async t => {
  const source = readFileSync(checkout, 'utf8')
  const { dir, file, runOptions } = fixture(t, source)
  const { target, samples } = suiteFor(project, id)
  const destination = join(dir, 'test_quote.py')
  const code = testCode(target, samples, file, destination, support)
  assert.match(code, /self\.subject\.quote\(10\)/)
  assert.ok(code.indexOf('def test_01_quote') < code.indexOf('def _load_source'))
  writeFileSync(destination, code)
  const execute = () => spawnSync(python, ['-I', '-B', destination], { timeout: 5000, encoding: 'utf8' })
  const before = execute()
  assert.equal(before.status, 1, before.stderr)
  assert.match(before.stderr, /failures=1, skipped=9/)
  writeFileSync(file, source.replace('quantity > 10', 'quantity >= 10'))
  assert.equal(evaluate(samples[1], await runCase(target, samples[1], runOptions)).status, 'pass')
  const after = execute()
  assert.equal(after.status, 0, after.stderr)
  assert.match(after.stderr, /OK \(skipped=9\)/)
  const basket = suiteFor(project, 'subject.py/Basket/total')
  writeFileSync(destination, testCode(basket.target, basket.samples, file, destination, support))
  const instance = execute()
  assert.equal(instance.status, 0, instance.stderr)
})
