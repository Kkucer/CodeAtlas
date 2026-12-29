import type { Tree } from '@lezer/common'

export type Kind = 'module' | 'class' | 'function' | 'variable' | 'field' | 'parameter'
export type Relation = '调用' | '继承' | '读取' | '写入' | '导入' | '类型' | '装饰'
export interface Span { from: number; to: number }
export interface Position extends Span { line: number; uri: string }

export interface SymbolInfo extends Position {
  id: string
  name: string
  kind: Kind
  parent?: SymbolInfo
  children: SymbolInfo[]
  bounds: Span
  doc?: string
  signature?: string
  binding?: 'static' | 'class' | 'property'
  annotation?: string
  value?: string
  iterable?: Expr
  expressionScope?: SymbolInfo
  expression?: Expr
  returns: Expr[]
  prefix?: string
  calculation?: string
  generator?: boolean
  async?: boolean
  globals: Set<string>
  nonlocals: Set<string>
  names: Map<string, SymbolInfo>
  imports: Map<string, string>
}

// A compact description of the expression, independent of the parser tree.
export interface Expr {
  path?: string[]
  call?: boolean
  type?: string
  op?: string
  parts?: Expr[]
}

export interface Use extends Position {
  scope: SymbolInfo
  path: string[]
  relation: Relation
  initializer?: SymbolInfo
  direct?: SymbolInfo
  imported?: string
  keyword?: string
}

export interface Source {
  uri: string
  path: string
  root: string
  text: string
}

export interface Parsed extends Source {
  tree: Tree
  starts: number[]
  module: SymbolInfo
  symbols: SymbolInfo[]
  uses: Use[]
  incomplete: boolean
}
export interface Edge { source: string; target: string; relation: Relation }
export interface GraphNode {
  id: string
  parent?: string
  name: string
  kind: Kind
  detail: string
  testable?: boolean
  file: string
  line: number
}
export interface Graph { nodes: GraphNode[]; edges: Edge[]; core: string[] }
export function testable(s: SymbolInfo) {
  return s.kind === 'function' && s.binding !== 'property' && (s.parent?.kind === 'module' ||
    (s.parent?.kind === 'class' && s.parent.parent?.kind === 'module' && !['__init__','__new__'].includes(s.name)))
}
export const kindLabel: Record<Kind, string> = {
  module: '模块', class: '类', function: '函数', field: '属性', variable: '变量', parameter: '参数'
}
export function label(s: SymbolInfo) {
  if (s.kind === 'function' && s.parent?.kind === 'class') return '方法'
  if (s.kind === 'variable' && s.parent?.kind === 'module' && /^[A-Z][A-Z_0-9]*$/.test(s.name)) return '常量'
  return kindLabel[s.kind]
}

export function ancestor(s: SymbolInfo | undefined, kind: Kind): SymbolInfo | undefined {
  while (s && s.kind !== kind) s = s.parent
  return s
}

export function lineAt(starts: number[], offset: number) {
  let low = 0, high = starts.length
  while (low + 1 < high) {
    const mid = (low + high) >>> 1
    if (starts[mid] <= offset) low = mid
    else high = mid
  }
  return low + 1
}
