import type { SyntaxNode as Node } from '@lezer/common'
import { lineAt, Parsed, SymbolInfo } from '../model'
import { children, declaration } from '../parse'

export interface Feature {
  symbol: SymbolInfo
  state: 'written' | 'stub' | 'partial' | 'contract'
  reason?: string
  line: number
  emptyReturns: number[]
}
export interface Marker { kind: 'todo' | 'issue'; line: number; text: string }
interface Facts {
  features: Feature[]
  header: string
  markers: Marker[]
  examples: { line: number; text: string }[]
  errorLine?: number
}
const cache = new WeakMap<Parsed, Facts>()

export function qualified(s: SymbolInfo) {
  const parts = [s.name]
  for (let p = s.parent; p && p.kind !== 'module'; p = p.parent) parts.unshift(p.name)
  return parts.join('.')
}

function inspect(file: Parsed, symbol: SymbolInfo): Feature {
  const def = declaration(file, symbol)
  const base: Feature = { symbol, state: 'written', line: symbol.line, emptyReturns: [] }
  if (def?.name === 'LambdaExpression') return base
  const body = def?.getChild('Body')
  if (!def || !body) return { ...base, state: 'partial', reason: '定义未写完' }
  const decorator = file.text.slice(symbol.bounds.from, def.from)
  const owner = symbol.parent?.signature || ''
  if (/@(?:\w+\.)?(?:abstractmethod|overload)\b/.test(decorator) ||
    (symbol.parent?.kind === 'class' && /\bProtocol\b/.test(owner))) return { ...base, state: 'contract' }
  const statements = children(body).flatMap(n => n.name === 'StatementGroup' ? children(n) : [n])
    .filter(c => ![':', ';'].includes(c.name))
  if (statements[0]?.name === 'ExpressionStatement' && statements[0].firstChild?.name === 'String') statements.shift()
  let stub: Node | undefined
  let partial = false
  const checkReturn = !!symbol.annotation && !symbol.generator && !/\b(?:None|Optional|Any|NoReturn|Never|Generator|Iterator)\b/.test(symbol.annotation)
  function visit(node: Node, depth = 0) {
    if (depth > 80 || ['FunctionDefinition', 'ClassDefinition', 'LambdaExpression'].includes(node.name)) return
    if (node.type.isError) partial = true
    if (node.name === 'RaiseStatement' && /^raise\s+(?:builtins\.)?NotImplementedError\b/.test(file.text.slice(node.from, node.to))) {
      stub ||= node
    }
    if (checkReturn && node.name === 'ReturnStatement' && children(node).length === 1) {
      base.emptyReturns.push(lineAt(file.starts, node.from))
    }
    for (let c = node.firstChild; c; c = c.nextSibling) visit(c, depth + 1)
  }
  for (const stmt of statements) visit(stmt)
  if (stub) return {
    ...base, state: statements.length === 1 && statements[0].from === stub.from ? 'stub' : 'partial',
    reason: '仍有 NotImplementedError', line: lineAt(file.starts, stub.from)
  }
  if (partial) return { ...base, state: 'partial', reason: '语句未写完' }
  if (statements.every(n => n.name === 'PassStatement' || n.name === 'ExpressionStatement' && n.firstChild?.name === 'Ellipsis')) {
    return { ...base, state: 'stub', reason: statements.length ? '只有占位语句' : '缺少函数体' }
  }
  return base
}

// Only syntax nodes can mark work as unfinished. Starter-kit instructions,
// strings and commented-out code do not describe the current implementation.
export function facts(file: Parsed): Facts {
  const cached = cache.get(file)
  if (cached) return cached
  const features = file.symbols.filter(s => s.kind === 'function').map(s => inspect(file, s))
  const values: Facts = { features, header: '', markers: [], examples: [] }
  const firstCode = children(file.tree.topNode)[0]?.from ?? file.text.length
  const comments: string[] = []
  const addExample = (line: number, text: string) => {
    if (values.examples.length < 24 && !values.examples.some(e => e.line === line)) {
      values.examples.push({ line, text: text.trim().slice(0, 200) })
    }
  }
  file.tree.iterate({
    enter(n) {
      if (!values.errorLine && n.type.isError) values.errorLine = lineAt(file.starts, n.from)
      if (n.name === 'AssertStatement' && n.node.parent?.name === 'Script') {
        addExample(lineAt(file.starts, n.from), file.text.slice(n.from, n.to))
      }
      if (n.name !== 'Comment') return
      const line = lineAt(file.starts, n.from)
      const raw = file.text.slice(n.from, n.to).replace(/^#+\s*/, '').trim()
      const before = file.text.slice(file.starts[line - 1], n.from).trim()
      if (n.from < firstCode && !/^(?:!|-\*-|coding[:=])/.test(raw) && comments.length < 60) comments.push(raw)
      const marker = /^(TODO|FIXME|BUG|待办|待实现|待修复|未解决)(?=\b|[\s:：]|$)[\s:：-]*(.*)$/i.exec(raw)
      if (marker && values.markers.length < 100) values.markers.push({
        kind: /^(TODO|待办|待实现)$/i.test(marker[1]) ? 'todo' : 'issue',
        line, text: (marker[2] || marker[1]).slice(0, 140)
      })
      if (before && /^(?:print\s*\(|assert\s+)/.test(before) && raw && !marker &&
        !features.some(({ symbol: s }) => s.bounds.from <= n.from && n.from < s.bounds.to)) addExample(line, before + '  # ' + raw)
    }
  })
  values.header = [...comments, file.module.doc || ''].filter(Boolean).join('\n').slice(0, 4800)
  cache.set(file, values)
  return values
}
