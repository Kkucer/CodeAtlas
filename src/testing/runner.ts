import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { dirname, join, relative, isAbsolute } from 'node:path'
import { expectation, Expectation, inputOf, Sample, Target, Value } from './cases'

export interface Frame { file: string; line: number; name: string; code: string; uri?: string }
export interface Report {
  actual?: Expectation
  problem?: string
  phase?: 'import' | 'setup' | 'call' | 'result'
  message?: string
  ms?: number
  stdout?: string
  stderr?: string
  trace?: number[]
  changes?: Record<number, string[]>
  returned?: number
  truncated?: boolean
  frames?: Frame[]
}
export type Status = 'pass' | 'fail' | 'error' | 'observed'
export interface Difference { path: string; expected?: Value; actual?: Value; reason: string }
export interface Result extends Report { status: Status; differences: Difference[] }
export interface RunOptions {
  resources: string
  python: string
  file: string
  timeout: number
  cwd?: string
  signal?: AbortSignal
  showLocals?: boolean
}

function compare(a: Value, b: Value, path: string, diffs: Difference[]) {
  if (a === b || diffs.length >= 32) return
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length) && diffs.length < 32; i++) {
      const place = path + '[' + i + ']'
      if (i >= a.length) diffs.push({ path: place, actual: b[i], reason: '多余元素' })
      else if (i >= b.length) diffs.push({ path: place, expected: a[i], reason: '缺少元素' })
      else compare(a[i], b[i], place, diffs)
    }
    return
  }
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (diffs.length >= 32) break
      const place = path + (/^[A-Za-z_]\w*$/.test(key) ? '.' + key : '[' + JSON.stringify(key) + ']')
      if (!Object.hasOwn(a, key)) diffs.push({ path: place, actual: b[key], reason: '多余字段' })
      else if (!Object.hasOwn(b, key)) diffs.push({ path: place, expected: a[key], reason: '缺少字段' })
      else compare(a[key], b[key], place, diffs)
    }
    return
  }
  const kind = (v: Value) => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v
  let reason = kind(a) === kind(b) ? '值不同' : '类型不同'
  if (typeof a === 'string' && typeof b === 'string') {
    const left = [...a], right = [...b]
    let i = 0
    while (left[i] === right[i] && i < left.length) i++
    reason = '从第 ' + (i + 1) + ' 个字符开始不同'
  }
  diffs.push({ path, expected: a, actual: b, reason })
}

export function evaluate(sample: Sample, report: Report): Result {
  const differences: Difference[] = []
  const a = sample.expected, b = report.actual
  let status: Status
  if (report.problem || !b) status = 'error'
  else if (!a) status = 'observed'
  else {
    if ('value' in a && 'value' in b) compare(a.value, b.value, '$', differences)
    else if (!('raises' in a && 'raises' in b && a.raises === b.raises)) {
      differences.push({
        path: '$', reason: 'raises' in b ? '抛出了不同的异常或预期为返回值' : '预期抛出异常，实际正常返回',
        expected: 'raises' in a ? a.raises : a.value, actual: 'raises' in b ? b.raises : b.value
      })
    }
    status = differences.length ? 'fail' : 'pass'
  }
  return { ...report, status, differences }
}

function readReport(raw: string, tag: string): Report {
  const data = JSON.parse(raw.slice(raw.lastIndexOf(tag) + tag.length).split('\n')[0]) as Report
  if (!data || typeof data !== 'object' || (data.actual && !expectation(data.actual)) || (!data.actual && !data.problem)) {
    throw Error('无效的 Python 响应')
  }
  return data
}

export function runCase(target: Target, sample: Sample, options: RunOptions): Promise<Report> {
  const { resources, python, file, signal, timeout } = options
  if (signal?.aborted) return Promise.resolve({ problem: '已停止' })
  const tag = 'ATLAS-' + randomUUID() + ':'
  return new Promise(resolve => {
    const startError = { problem: '无法启动 Python，请检查 codeAtlas.pythonPath。' }
    let child: ChildProcessWithoutNullStreams
    try {
      child = spawn(python, ['-I', '-B', join(resources, 'runner.py')], {
        cwd: options.cwd || dirname(file), shell: false, windowsHide: true, detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe']
      })
    } catch { resolve(startError); return }
    let stdout = '', stderr = '', finished = false
    const done = (report: Report) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      resolve(report)
    }
    const stop = (problem: string) => {
      if (finished) return
      if (child.pid && process.platform !== 'win32') {
        try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
      } else child.kill('SIGKILL')
      done({ problem })
    }
    const cancel = () => stop('已停止')
    const timer = setTimeout(() => stop('运行超时（' + timeout + ' 毫秒）'), timeout)
    signal?.addEventListener('abort', cancel, { once: true })
    child.stdin.on('error', () => { }) // Exit and spawn errors are handled below.
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', text => { stdout += text; if (stdout.length > 192 * 1024) stop('输出超过限制') })
    child.stderr.on('data', text => { stderr = (stderr + text).slice(-4096) })
    child.on('error', () => done(startError))
    child.on('close', (code) => {
      if (finished) return
      if (!stdout.includes(tag)) return done({ problem: 'Python 未返回结果（退出码 ' + code + '）', stderr })
      try { done(readReport(stdout, tag)) } catch { done({ problem: '无法读取 Python 测试结果', stderr }) }
    })
    child.stdin.end(JSON.stringify({
      target: { name: target.name, owner: target.owner, instance: target.instance },
      sample: inputOf(sample), file, tag, showLocals: options.showLocals
    }), 'utf8')
  })
}

function py(value: Value): string {
  if (value === null) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (Array.isArray(value)) return '[' + value.map(py).join(', ') + ']'
  if (typeof value === 'object') return '{' + Object.entries(value).map(([k, v]) => py(k) + ': ' + py(v)).join(', ') + '}'
  return JSON.stringify(value)
}
function pyArgs(args: Value[] = [], kwargs?: Record<string, Value>) {
  const parts = args.map(py)
  if (kwargs && Object.keys(kwargs).length) parts.push('**' + py(kwargs))
  return parts.join(', ')
}

function pyMember(object: string, name: string) {
  return /^[\p{ID_Start}_][\p{ID_Continue}_]*$/u.test(name) && !name.startsWith('__')
    ? object + '.' + name : 'getattr(' + object + ', ' + py(name) + ')'
}

// Emit data as literals only. Model text, paths and user inputs never become executable snippets.
export function testCode(target: Target, samples: Sample[], file: string, destination: string, support: string) {
  const rel = relative(dirname(destination), file)
  const source = isAbsolute(rel) ? 'Path(' + py(file) + ')' : 'Path(__file__).parent / ' + py(rel.split('\\').join('/'))
  const helperStart = support.indexOf('def _load_source(')
  if (helperStart < 0) throw Error('无法读取测试辅助函数。')
  const lines = ['# CodeAtlas · 自动生成的 Python 单元测试', support.slice(0, helperStart).trim(), 'import unittest', '', '',
    'class GeneratedTests(unittest.TestCase):',
    '    def setUp(self):',
    '        self.subject = _load_source(' + source + ')']
  const owner = target.owner ? pyMember('self.subject', target.owner) : 'self.subject'
  const fn = pyMember(target.instance ? 'instance' : owner, target.name)
  for (const [i, s] of samples.entries()) {
    const name = 'test_' + String(i + 1).padStart(2, '0') + '_' + (target.name.replace(/[^\p{L}\p{N}_]/gu, '_') || 'case')
    const args = pyArgs(s.args, s.kwargs)
    const call = '_resolve(' + fn + '(' + args + '))'
    lines.push('')
    if (!s.expected) lines.push('    @unittest.skip("请先填写正确的预期结果")')
    lines.push('    def ' + name + '(self):', '        ' + py(s.name))
    if (target.instance) lines.push('        instance = ' + owner + '(' + pyArgs(s.initArgs, s.initKwargs) + ')')
    if (s.expected && 'raises' in s.expected) {
      lines.push('        _check_args(' + fn + (args ? ', ' + args : '') + ')',
        '        with self.assertRaises(Exception) as error:', '            ' + call,
        '        self.assertEqual(type(error.exception).__name__, ' + py(s.expected.raises) + ')')
    } else {
      lines.push('        expected = ' + (s.expected ? py(s.expected.value) : 'None  # TODO 确认预期值后删除上面的 skip'),
        '        actual = _json_value(' + call + ')',
        '        self.assertEqual(_typed(actual), _typed(expected))')
    }
  }
  lines.push('', '', '# 以下辅助函数仅依赖 Python 标准库。', support.slice(helperStart).trim(), '', '',
    'def _typed(value):',
    '    # Python 将 True 和 1 视为相等，测试中单独区分布尔值。',
    '    if isinstance(value, bool):',
    '        return (bool, value)',
    '    if isinstance(value, list):',
    '        return [_typed(v) for v in value]',
    '    if isinstance(value, dict):',
    '        return {k: _typed(v) for k, v in value.items()}',
    '    return value', '', '',
    'if __name__ == "__main__":', '    unittest.main(verbosity=2)', '')
  return lines.join('\n')
}
