import { parser } from '@lezer/python'
import type { SyntaxNode as Node } from '@lezer/common'
import { children } from '../parse'
import { type SymbolInfo, type Parsed, testable } from '../model'
import type { Project } from '../project'

export type Value = string | boolean | number | null | Value[] | { [key: string]: Value }
export type Expectation = { value: Value } | { raises: string }
export interface Input {
  args: Value[]
  kwargs?: Record<string, Value>
  initArgs?: Value[]
  initKwargs?: Record<string, Value>
}
export interface Sample extends Input {
  name: string
  origin: '文档' | '本地' | '手动' | 'AI' | '导入'
  expected?: Expectation
  proposal?: Expectation
  proposalSource?: 'AI' | '导入'
  source?: '文档' | '手动' | '参考' | '已确认' | '快照'
}
export interface Target {
  id: string
  name: string
  owner?: string
  instance: boolean
  signature: string
  constructorSignature?: string
  path: string
  uri: string
  line: number
  async: boolean
  generator: boolean
}
export const maxCases = 60
export const maxData = 16384

export function targetOf(project: Project, symbol: SymbolInfo): Target {
  if (!testable(symbol)) throw Error('请选择模块中的函数，或类中的普通方法。')
  const file = project.files.get(symbol.uri)!
  const owner = symbol.parent?.kind === 'class' ? symbol.parent : undefined
  const instance = !!owner && !symbol.binding
  const init = instance && owner ? project.member(owner, '__init__') : undefined
  return {
    id: symbol.id, name: symbol.name, owner: owner?.name, instance,
    signature: symbol.signature || symbol.name, constructorSignature: init?.signature,
    path: file.path, uri: file.uri, line: symbol.line, async: !!symbol.async, generator: !!symbol.generator
  }
}

export function isValue(item: unknown, depth = 0): item is Value {
  if (depth > 20) return false
  if (item === null || typeof item === 'string' || typeof item === 'boolean') return true
  if (typeof item === 'number') return Number.isFinite(item) && (!Number.isInteger(item) || Number.isSafeInteger(item))
  if (Array.isArray(item)) return item.every(v => isValue(v, depth + 1))
  return typeof item === 'object' && Object.values(item).every(v => isValue(v, depth + 1))
}

export function expectation(raw: unknown): Expectation | undefined {
  if (raw && typeof raw === 'object') {
    if ('raises' in raw && !('value' in raw) && typeof raw.raises === 'string' && /^[\p{L}_][\p{L}\p{N}_]*$/u.test(raw.raises)) return { raises: raw.raises }
    if ('value' in raw && !('raises' in raw) && isValue(raw.value)) return { value: raw.value }
  }
}

export function validateSample(item: unknown, origin: Sample['origin'], instance: boolean): Sample {
  if (!item || typeof item !== 'object' || JSON.stringify(item).length > maxData) throw Error('用例不是有效对象，或超过 16 KiB。')
  const s = item as Record<string, unknown>
  const name = typeof s.name === 'string' && s.name.trim() ? s.name.trim().slice(0, 100) : '自定义用例'
  if (!Array.isArray(s.args) || !isValue(s.args)) throw Error('位置参数 args 必须是 JSON 数组，数字应在安全范围内。')
  const sample: Sample = { name, origin, args: s.args }
  if (s.initArgs !== undefined) {
    if (!instance || !Array.isArray(s.initArgs) || !isValue(s.initArgs)) throw Error('实例方法的构造参数 initArgs 必须为数组。')
    sample.initArgs = s.initArgs
  }
  for (const prop of ['kwargs', 'initKwargs'] as const) {
    const v = s[prop]
    if (v === undefined) continue
    if ((prop === 'initKwargs' && !instance) || !v || typeof v !== 'object' || Array.isArray(v) || !isValue(v)) {
      throw Error(prop + ' 必须是 JSON 对象，构造参数仅限实例方法。')
    }
    sample[prop] = v as Record<string, Value>
  }
  if (s.expected !== undefined && s.expected !== null) {
    const check = expectation(s.expected)
    if (!check) throw Error('预期须使用 {"value": 具体值} 或 {"raises": "异常类型"}。')
    if (origin === 'AI' || origin === '导入') { sample.proposal = check; sample.proposalSource = origin }
    else { sample.expected = check; sample.source = origin === '文档' ? '文档' : '手动' }
  }
  return sample
}

export function inputOf(s: Input): Input {
  const { args, kwargs, initArgs, initKwargs } = s
  return { args, kwargs, initArgs, initKwargs }
}

export function inputKey(s: Input) {
  return JSON.stringify([s.args, s.kwargs || {}, s.initArgs || [], s.initKwargs || {}], (_k, v) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v)
}

export function addUnique(existing: Sample[], incoming: Sample[], limit = maxCases) {
  const keys = new Set(existing.map(inputKey))
  for (const item of incoming) {
    if (existing.length >= limit) break
    const key = inputKey(item)
    if (!keys.has(key)) {
      keys.add(key)
      existing.push(item)
    }
  }
  return existing
}

// Read a small JSON-compatible subset of Python literals. Never evaluate docstrings.
function literal(n: Node, text: string, depth = 0): Value | undefined {
  if (depth > 16) return
  const raw = text.slice(n.from, n.to)
  switch (n.name) {
    case 'None': return null
    case 'Boolean': return raw === 'True'
    case 'UnaryExpression':
    case 'Number': {
      if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)) return
      const v = Number(raw)
      return isValue(v) ? v : undefined
    }
    case 'String': {
      try {
        if (raw.startsWith('"')) return JSON.parse(raw)
        if (raw.startsWith("'") && raw.endsWith("'") && !raw.startsWith("'''")) {
          return JSON.parse('"' + raw.slice(1, -1).replace(/\\'/g, "'").replace(/"/g, '\\"') + '"')
        }
      } catch { return }
      return
    }
    case 'ArrayExpression': case 'TupleExpression': {
      const items = children(n).slice(1, -1).filter(c => c.name !== ',').map(c => literal(c, text, depth + 1))
      return items.every((v): v is Value => v !== undefined) ? items : undefined
    }
    case 'DictionaryExpression': {
      const items = children(n).slice(1, -1).filter(c => c.name !== ',')
      const result: Record<string, Value> = Object.create(null)
      for (let i = 0; i < items.length; i += 3) {
        if (!items[i + 2] || items[i + 1]?.name !== ':') return
        const key = literal(items[i], text, depth + 1)
        const value = literal(items[i + 2], text, depth + 1)
        if (typeof key !== 'string' || value === undefined) return
        result[key] = value
      }
      return result
    }
  }
}

function expression(text: string) {
  const root = parser.parse(text).topNode
  if (children(root).length !== 1 || root.firstChild?.name !== 'ExpressionStatement') return
  const node = root.firstChild.firstChild
  if (node && node.from === 0 && node.to === text.length) return node
}

function docArgs(node: Node, text: string) {
  const parts = children(node.getChild('ArgList')).slice(1, -1)
  const args: Value[] = []
  const kwargs: Record<string, Value> = Object.create(null)
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].name === ',') continue
    const keyword = parts[i + 1]?.name === 'AssignOp'
    const key = text.slice(parts[i].from, parts[i].to)
    if (keyword) i += 2
    if (!parts[i]) return
    const value = literal(parts[i], text)
    if (value === undefined) return
    if (keyword) kwargs[key] = value
    else args.push(value)
  }
  return { args, kwargs: Object.keys(kwargs).length ? kwargs : undefined }
}

function fromDocs(s: SymbolInfo, target: Target): Sample[] {
  const samples: Sample[] = []
  const lines = (s.doc || '').split(/\r?\n/).map(l => l.trim())
  for (let i = 0; i < lines.length - 1; i++) {
    if (!lines[i].startsWith('>>>')) continue
    const text = lines[i].slice(3).trim().replace(/^await\s+/, '')
    const call = expression(text)
    if (call?.name !== 'CallExpression' || !call.firstChild) continue
    const fn = call.firstChild
    const base = text.slice(fn.from, fn.to)
    let init
    if (target.instance) {
      const obj = fn.firstChild
      if (fn.name !== 'MemberExpression' || obj?.name !== 'CallExpression' ||
        text.slice(obj.from, obj.firstChild?.to) !== target.owner || !base.endsWith('.' + s.name)) continue
      init = docArgs(obj, text)
      if (!init) continue
    } else if (base !== s.name && base !== target.owner + '.' + s.name) continue
    const args = docArgs(call, text)
    if (!args) continue
    const answer = lines[i + 1]
    let expected: Expectation | undefined
    if (answer.startsWith('Traceback ')) {
      for (let j = i + 2; j < lines.length && !lines[j].startsWith('>>>'); j++) {
        const name = /^([\w]+(?:Error|Exception))(?::|$)/.exec(lines[j])?.[1]
        if (name) { expected = { raises: name }; break }
      }
    } else {
      const node = expression(answer)
      const value = node && literal(node, answer)
      if (value !== undefined && value !== null) expected = { value }
      if (node?.name === 'None') expected = { value: null }
    }
    if (expected) samples.push({ name: '文档示例 ' + (samples.length + 1), origin: '文档', source: '文档', ...args, initArgs: init?.args, initKwargs: init?.kwargs, expected })
  }
  return samples
}

interface Slot {
  name: string
  optional: boolean
  keyword: boolean
  prefix?: string
  values: Value[]
  boundaries: { value: Value; label: string }[]
}
function variants(type: string, name: string): Value[] {
  const t = type.replace(/['"]/g, '').replace(/\btyping\./g, '').replace(/^Optional\[(.+)\]$/, '$1').split('|')[0].trim().toLowerCase()
  if (t === 'bool' || (!t && /^(is_|has_|enabled|flag)/i.test(name))) return [true, false]
  if (t === 'str' || (!t && /^(name|s|text|word|title|key|value_str|path|url|email|message)$/i.test(name))) {
    return ['abc', '', ' ', '中文🙂', 'a', '0', 'a\nb', 'x'.repeat(128)]
  }
  if (/^(?:list|sequence|iterable|tuple|array|set)(?:\[|$)/.test(t) || (!t && /^(xs|items|arr|nums|numbers|values|seq|data)$/i.test(name))) {
    const unit = /\[str\]/.test(t) ? 'a' : 1
    const more = unit === 'a' ? [['', 'a'], ['中', '文', '🙂'], ['b', 'a']] : [[-1, 0, 1], [2, 1], [0, 0, 0]]
    return [[unit], [], [unit, unit], [unit, unit, unit], ...more, Array(32).fill(unit)]
  }
  if (/^(dict|mapping)(?:\[|$)/.test(t)) return [{ key: 1 }, {}, { key: null }, { key: 0 }, { '': 0 }, { a: 1, b: 2 }]
  if (t === 'float') return [1.5, 0, -1.5, 0.001, -0.001, 1000000.5]
  return [1, 0, -1, 2, 100, -100, 2147483647, -2147483648]
}

function slots(project: Project, s: SymbolInfo, skipFirst: boolean) {
  const file = project.files.get(s.uri)!
  const params = s.children.filter(p => p.kind === 'parameter').slice(skipFirst ? 1 : 0)
  const result: Slot[] = []
  let keyword = false, prev = s.to
  for (const param of params) {
    const between = file.text.slice(prev, param.from)
    if (/(?:^|[,()])\s*\*\s*,/.test(between) || param.prefix) keyword = true
    prev = param.to
    if (param.prefix) {
      const unit = variants(param.annotation || 'int', param.name)[0]
      let key = 'extra'
      while (params.some(p => p.name === key)) key += '_'
      const values: Value[] = param.prefix === '*' ? [[], [unit], [unit, unit]] : [{}, { [key]: unit }]
      result.push({ name: param.name, optional: false, keyword, prefix: param.prefix, values, boundaries: [] })
      continue
    }
    const values = variants(project.type(param), param.name)
    if (/\b(?:Optional|None)\b/.test(param.annotation || '') || param.value === 'None') values.splice(1, 0, null)
    const defaultNode = param.value ? expression(param.value) : undefined
    const initial = defaultNode && literal(defaultNode, param.value!)
    if (initial !== null && initial !== undefined) values.unshift(initial)
    result.push({ name: param.name, optional: !!param.value, keyword, values, boundaries: [] })
  }
  getBoundaries(file, s, result)
  return result
}

function getBoundaries(file: Parsed, s: SymbolInfo, slots: Slot[]) {
  const text = (n: Node) => file.text.slice(n.from, n.to)
  file.tree.iterate({
    from: s.bounds.from, to: s.bounds.to, enter(ref) {
      if (ref.from < s.bounds.from || ref.to > s.bounds.to) return
      if (['FunctionDefinition', 'ClassDefinition', 'LambdaExpression'].includes(ref.name) &&
        ref.from > s.from && s.signature?.includes('def ')) return false
      if (ref.name !== 'BinaryExpression') return
      const [left, op, right] = children(ref.node)
      if (!left || !op || !right || !['==', '!=', '<', '<=', '>', '>=', 'is'].includes(text(op))) return
      for (const [key, value] of [[left, right], [right, left]]) {
        const subject = text(key)
        const length = /^len\(\s*([\p{L}\p{N}_]+)\s*\)$/u.exec(subject)
        const slot = slots.find(p => p.name === (length?.[1] || subject))
        if (!slot || slot.prefix === '**' || slot.boundaries.length >= 12) continue
        const threshold = literal(value, file.text)
        if (length && typeof threshold === 'number' && Number.isInteger(threshold)) {
          const example = slot.values.find(v => Array.isArray(v) && v.length)
          for (const n of [threshold - 1, threshold, threshold + 1]) {
            if (n < 0 || n > 256) continue
            const input = Array.isArray(example) ? Array(n).fill(example[0]) : 'x'.repeat(n)
            slot.boundaries.push({ value: input, label: 'len(' + slot.name + ') = ' + n })
          }
        } else if (!length && !slot.prefix) {
          if (typeof threshold === 'number' && Math.abs(threshold) < Number.MAX_SAFE_INTEGER) {
            for (const n of [threshold - 1, threshold, threshold + 1]) slot.boundaries.push({ value: n, label: slot.name + ' = ' + n })
          } else if (threshold === null || typeof threshold === 'string' && threshold.length <= 80) {
            slot.boundaries.push({ value: threshold, label: slot.name + ' = ' + JSON.stringify(threshold) })
          }
        }
      }
    }
  })
}

export function generate(project: Project, symbol: SymbolInfo, extended = false) {
  const target = targetOf(project, symbol)
  const method = target.owner && symbol.binding !== 'static'
  const params = slots(project, symbol, !!method)
  const init = target.instance ? project.member(symbol.parent!, '__init__') : undefined
  const ctor = init ? slots(project, init, true) : []
  const output = fromDocs(symbol, target)
  const limit = extended ? 40 : 12
  function add(name: string, slot?: Slot, value?: Value, defaults = false) {
    if (output.length >= limit) return
    const item: Sample = { origin: '本地', name, args: [] }
    function fill(list: Slot[], args: Value[], kwargs: Record<string, Value>) {
      for (const p of list) {
        if (defaults && p.optional) continue
        const v = p === slot ? value! : p.values[0]
        if (p.prefix === '*' && Array.isArray(v)) args.push(...v)
        else if (p.prefix === '**') Object.assign(kwargs, v)
        else if (p.keyword) kwargs[p.name] = v
        else args.push(v)
      }
      return Object.keys(kwargs).length ? kwargs : undefined
    }
    item.kwargs = fill(params, item.args, Object.create(null))
    if (target.instance) {
      item.initArgs = []
      item.initKwargs = fill(ctor, item.initArgs, Object.create(null))
    }
    if (JSON.stringify(item).length <= maxData) addUnique(output, [item], limit)
  }
  add('常规输入')
  if ([...params, ...ctor].some(p => p.optional)) add('使用默认参数', undefined, undefined, true)
  for (const p of [...params, ...ctor]) {
    for (const { label, value } of p.boundaries) add('临界值 · ' + label, p, value)
  }
  for (let i = 1; i < (extended ? 10 : 4); i++) {
    for (const p of [...params, ...ctor]) {
      if (i >= p.values.length) continue
      const v = p.values[i]
      const label = JSON.stringify(v)
      add(p.name + ' = ' + (label.length > 26 ? label.slice(0, 24) + '…' : label), p, v)
    }
  }
  return output.slice(0, limit)
}
