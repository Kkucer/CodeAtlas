import * as vscode from 'vscode'
import { label, Position, testable } from './model'
import { describeType, parameters, purpose } from './explain'
import { Project } from './project'

export const workflowCommand = 'codeAtlas.workflow'
export const jumpCommand = 'codeAtlas.jump'

export function hover(project: Project, document: vscode.TextDocument, position: vscode.Position) {
  const uri = document.uri.toString()
  const hit = project.hit(uri, document.offsetAt(position))
  if (!hit) {
    const builtin = project.builtin(uri, document.offsetAt(position))
    if (!builtin) return
    const [args, description, result] = builtin.info
    const md = new vscode.MarkdownString('**Python 内置函数**')
    md.appendCodeblock(builtin.name + '(' + args + ')', 'python')
    md.appendText(description)
    md.appendMarkdown('\n\n**返回值**　').appendText(result || '取决于传入的数据')
    return new vscode.Hover(md, new vscode.Range(document.positionAt(builtin.from), document.positionAt(builtin.to)))
  }
  const s = hit.symbol
  const md = new vscode.MarkdownString()
  md.isTrusted = { enabledCommands: [jumpCommand, workflowCommand, 'codeAtlas.testing'] }
  const line = (name: string, value: string) => {
    md.appendMarkdown('\n\n**' + name + '**　').appendText(value)
  }
  const link = (pos: Position, title: string) => {
    const args = encodeURIComponent(JSON.stringify([s.id, pos.uri, pos.from]))
    const text = title.replace(/[\\[\]()`*_<>]/g, '\\$&').replace(/[\r\n]/g, ' ')
    md.appendMarkdown('[' + text + '](command:' + jumpCommand + '?' + args + ')')
  }
  md.appendMarkdown('**' + label(s) + '**　').appendText(s.name)
  if (s.signature) md.appendCodeblock(s.signature.replaceAll('```', '` ` `'), 'python')
  md.appendMarkdown('\n\n').appendText(purpose(project, s))
  if (s.doc) line('说明', s.doc.split(/\n\s*\n/)[0].slice(0, 320))
  if (s.kind === 'function' || s.kind === 'class') {
    const args = parameters(s)
    if (args.length) {
      md.appendMarkdown('\n\n**' + (s.kind === 'class' ? '构造参数' : '参数') + '**')
      for (const arg of args.slice(0, 12)) {
        md.appendMarkdown('\n- ')
        link(arg, (arg.prefix || '') + arg.name)
        md.appendText('　' + describeType(project, arg) + (arg.value ? '，默认 ' + arg.value : ''))
      }
      if (args.length > 12) md.appendText(' 等 ' + args.length + ' 个参数')
    } else if (s.kind === 'function') line('参数', '无')
    line(s.kind === 'class' ? '创建结果' : s.async && !s.generator ? '等待完成后返回' : '返回值',
      s.kind === 'class' ? s.name + ' 实例' : describeType(project, s))
  } else if (s.kind !== 'module') {
    line('类型', describeType(project, s))
    if (s.value) line(s.kind === 'parameter' ? '默认值' : '初始表达式', s.value)
  }
  md.appendMarkdown('\n\n---\n\n**定义**　')
  link(s, project.files.get(s.uri)!.path + ':' + s.line)
  if (s.kind === 'function' || s.kind === 'class') {
    const args = encodeURIComponent(JSON.stringify([s.id]))
    md.appendMarkdown('　[查看工作流程](command:' + workflowCommand + '?' + args + ')')
    if (testable(s)) md.appendMarkdown('　[生成测试](command:codeAtlas.testing?' + args + ')')
  }
  const refs = project.references.get(s.id) || []
  if (refs.length) {
    md.appendMarkdown('\n\n**相关位置 · ' + refs.length + '**')
    for (const ref of refs.slice(0, 6)) {
      md.appendMarkdown('\n- ').appendText(ref.relation + '　')
      link(ref, project.files.get(ref.uri)!.path + ':' + ref.line +
        (ref.scope.kind === 'module' ? '' : ' · ' + ref.scope.name))
    }
  }
  return new vscode.Hover(md, new vscode.Range(document.positionAt(hit.from), document.positionAt(hit.to)))
}
