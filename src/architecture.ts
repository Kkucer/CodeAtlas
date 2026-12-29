import type { Parsed, SymbolInfo } from './model'
import type { Project } from './project'

interface ModuleInfo {
  file: Parsed
  entry: boolean
  uses: Set<string>
  users: Set<string>
}

export interface Overview {
  description: string
  path: { name: string; id: string }[]
  modules: { id: string; name: string; text: string }[]
}

const cache = new WeakMap<Project, ModuleInfo[]>()

// Rank modules by connections between files. A long file with many locals
// should not displace a small entry point or a shared library.
function modules(project: Project) {
  const previous = cache.get(project)
  if (previous) return previous
  const index = new Map<string, ModuleInfo>()
  for (const file of project.files.values()) {
    const entry = /(?:^|\/)__main__\.pyw?$/.test(file.path) ||
      file.tree.topNode.getChildren('IfStatement').some(node => {
        const end = node.getChild('Body')?.from
        return end !== undefined && /^if\s*\(?\s*(?:__name__\s*==\s*['"]__main__['"]|['"]__main__['"]\s*==\s*__name__)\s*\)?\s*$/.test(file.text.slice(node.from, end))
      })
    index.set(file.uri, { file, entry, uses: new Set(), users: new Set() })
  }
  for (const edge of project.edges) {
    const source = project.symbols.get(edge.source)!
    const target = project.symbols.get(edge.target)!
    if (source.uri === target.uri) continue
    index.get(source.uri)!.uses.add(target.uri)
    index.get(target.uri)!.users.add(source.uri)
  }
  const score = (m: ModuleInfo) => m.users.size * 2 + m.uses.size +
    (m.file.module.names.has('main') || /(?:^|\/)main\.pyw?$/.test(m.file.path) ? 3 : 0)
  const ordered = [...index.values()].sort((a, b) =>
    Number(b.entry) - Number(a.entry) || score(b) - score(a) || a.file.path.localeCompare(b.file.path))
  cache.set(project, ordered)
  return ordered
}

export function coreModules(project: Project) {
  return modules(project).slice(0, 8).map(m => m.file.module.id)
}

function qualified(s: SymbolInfo) {
  return s.parent?.kind === 'class' ? s.parent.name + '.' + s.name : s.name
}

function firstLine(doc?: string) {
  const line = doc?.split('\n')[0].trim().replace(/[。.!！]+$/, '')
  return line && (line.length > 80 ? line.slice(0, 79) + '…' : line)
}

// This runs only on an explicit overview request. Use resolved call sites,
// not initializer graph edges (which can also start at a variable).
export function summarize(project: Project): Overview {
  const ordered = modules(project)
  const calls = new Map<string, Set<SymbolInfo>>()
  let functions = 0, classes = 0
  for (const target of project.symbols.values()) {
    if (target.kind === 'function') functions++
    else if (target.kind === 'class') classes++
    else continue
    for (const ref of project.references.get(target.id) || []) {
      if (ref.relation !== '调用' || target === ref.scope) continue
      const list = calls.get(ref.scope.id) || new Set()
      list.add(target)
      calls.set(ref.scope.id, list)
    }
  }
  const entry = ordered.find(m => m.entry)
  const hub = ordered.reduce<ModuleInfo | undefined>((a, b) => !a || b.users.size > a.users.size ? b : a, undefined)
  let description = '已分析 ' + ordered.length + ' 个 Python 文件，包含 ' + classes + ' 个类和 ' + functions + ' 个函数或方法。'
  if (entry) description += '可以从 ' + entry.file.path + ' 的脚本入口开始阅读。'
  if (hub && hub.users.size > 1) description += hub.file.path + ' 被 ' + hub.users.size + ' 个模块使用。'
  const main = entry?.file.module || ordered.find(m => calls.has(m.file.module.id))?.file.module
  let start = main && calls.has(main.id) ? main : undefined
  if (!start) {
    for (const { file } of ordered) {
      const fn = file.module.names.get('main')
      if (fn && calls.has(fn.id)) { start = fn; break }
    }
  }
  if (!start) {
    for (const [id, list] of calls) {
      if (!start || list.size > calls.get(start.id)!.size) start = project.symbols.get(id)
    }
  }
  const path: Overview['path'] = []
  const seen = new Set<string>()
  while (start && path.length < 5) {
    const node: SymbolInfo = start
    path.push({ id: node.id, name: qualified(node) })
    seen.add(node.id)
    const next: SymbolInfo[] = [...(calls.get(node.id) || [])].filter(n => !seen.has(n.id))
    start = next.find(n => calls.has(n.id)) || next.find(n => n.kind === 'function') || next[0]
  }
  const details = ordered.slice(0, 5).map(({ file, uses }) => {
    const exposed = file.module.children.filter(s => ['class', 'function'].includes(s.kind) && !s.name.startsWith('_'))
    const feature = exposed.find(s => s.doc)
    const doc = firstLine(file.module.doc)
    const sentences: string[] = []
    if (doc) sentences.push(doc)
    else if (feature) sentences.push(feature.name + ' ' + firstLine(feature.doc))
    const others = exposed.filter(s => doc || s !== feature).slice(0, 3)
    if (others.length) sentences.push((sentences.length ? '还提供 ' : '提供 ') + others.map(s => s.name).join('、'))
    if (uses.size) {
      const deps = [...uses].slice(0, 3).map(uri => project.files.get(uri)!.path)
      sentences.push('依赖 ' + deps.join('、') + (uses.size > 3 ? ' 等模块' : ''))
    }
    if (!sentences.length) sentences.push('包含 ' + file.module.children.length + ' 个顶层定义')
    return { id: file.module.id, name: file.path, text: sentences.join('。') + '。' }
  })
  return { description, path, modules: details }
}
