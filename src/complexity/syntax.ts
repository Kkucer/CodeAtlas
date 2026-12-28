import type { SyntaxNode as Node } from '@lezer/common'
import type { Parsed, SymbolInfo } from '../model'
import { children } from '../parse'

export function declaration(file: Parsed, fn: SymbolInfo): Node | undefined {
  let n: Node | null = file.tree.resolveInner(fn.from, 1)
  while (n) {
    if (n.name === 'FunctionDefinition') return n
    if (n.name === 'AssignStatement') {
      let rhs = n.lastChild
      while (rhs?.name === 'ParenthesizedExpression') rhs = rhs.firstChild?.nextSibling || null
      return rhs?.name === 'LambdaExpression' ? rhs : undefined
    }
    n = n.parent
  }
}

export function bodyParts(body: Node) {
  return children(body).flatMap(c => c.name === 'StatementGroup' ? children(c) : [c])
    .filter(c => c.name !== ':' && c.name !== ';')
}

export function grouped(nodes: Node[]): Node[][] {
  const chunks: Node[][] = [[]]
  for (const n of nodes) {
    if (n.name === ',') chunks.push([])
    else chunks[chunks.length - 1].push(n)
  }
  return chunks.filter(c => c.length)
}

export function argsOf(call: Node) {
  return grouped(children(call.getChild('ArgList')).slice(1, -1))
}

export function hasSyntaxError(node: Node) {
  let error = false
  const tree = node.toTree()
  tree.iterate({
    enter(ref) {
      if (error) return false
      if (ref.type.isError) error = true
    }
  })
  return error
}

export function unwrapped(node: Node) {
  while (node.name === 'ParenthesizedExpression' && node.firstChild?.nextSibling) node = node.firstChild.nextSibling
  return node
}
