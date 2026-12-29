'use strict'
const vscode = acquireVsCodeApi()
const app = document.querySelector('#app')
let message, historyIndex = 0, editing = false, draft, ai = {}, hideAI = false
const expanded = new Map()
function el(tag, cls = '', text) {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text !== undefined) node.textContent = text
  return node
}
const paths = {
  book: 'M8 4 Q5 1 1 2v11q4-1 7 1 3-2 7-1V2Q11 1 8 4v10',
  history: 'M2 7a6.2 6.2 0 1 1 .8 4 M2 3v4h4 M8 4v4l3 2',
  arrow: 'M2 8h12 M9 3l5 5-5 5', go: 'M3 13L13 3H5 M13 3v8',
  sparkle: 'M6 3l1.5 4.5L12 9l-4.5 1.5L6 15l-1.5-4.5L0 9l4.5-1.5z M12 1v5 M9.5 3.5h5',
  pencil: 'M2 11l9-9 3 3-9 9H2z M9 4l3 3',
  check: 'M2 8l4 4 8-8', chevron: 'M6 3l5 5-5 5',
  close: 'M3 3l10 10 M3 13L13 3',
  file: 'M3 1.5h6l4 4v9H3z M9 1.5v4h4 M5.5 8.5h5 M5.5 11h4',
  place: 'M2 6V2h4 M10 2h4v4 M14 10v4h-4 M6 14H2v-4 M5 8a3 3 0 1 0 6 0 3 3 0 1 0-6 0'
}
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('class', 'icon ' + name)
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  path.setAttribute('d', paths[name])
  svg.append(path)
  return svg
}
function button(text, title, action, cls = 'link', image) {
  const node = el('button', cls)
  node.type = 'button'
  node.title = title
  node.setAttribute('aria-label', title)
  if (image) node.append(icon(image))
  if (text) node.append(el('span', '', text))
  node.addEventListener('click', action)
  return node
}
function post(type, data = {}) {
  vscode.postMessage({ type, ticket: message.ticket, ...data })
}
function details(title, key, count, open = false) {
  const node = el('details', 'section')
  const head = el('summary')
  head.append(icon('chevron'), el('span', 'section-title', title))
  if (count !== undefined) head.append(el('span', 'number', String(count)))
  node.append(head)
  node.open = expanded.get(key) ?? open
  node.addEventListener('toggle', () => { if (node.isConnected) expanded.set(key, node.open) })
  return node
}
function header(title, image) {
  const bar = el('header')
  const label = el('div', 'kicker')
  label.append(icon(image), el('span', '', title))
  bar.append(label)
  app.append(bar)
  return bar
}
function aiActions(target, task) {
  if (!message.trusted) return
  const name = task ? 'AI 解释' : 'AI 梳理'
  const use = button(ai.busy ? '停止' : name, ai.busy ? '停止模型请求' : name, () => {
    hideAI = false
    post(ai.busy ? 'stop' : 'ai')
  }, 'secondary', ai.busy ? 'close' : 'sparkle')
  use.title = task ? '向所选模型发送题面、接口说明和示例' : '向所选模型发送项目摘要和进度'
  target.append(use)
}
function assistance(task = false) {
  if (!message.trusted || hideAI || !ai.busy && !ai.text && !ai.notice) return
  const box = el('aside', 'response')
  box.setAttribute('aria-live', 'polite')
  if (ai.busy) box.append(el('span', 'muted', task ? '正在用中文梳理题意…' : '正在整理当前进度…'))
  else {
    const row = el('div', 'actions')
    row.append(el('strong', '', ai.text ? 'AI 参考' : '模型提示'), el('span', 'spacer'),
      button('', '收起模型回复', () => { hideAI = true; render() }, 'tool', 'close'))
    box.append(row, el('div', 'ai-text', ai.text || ai.notice))
    if (ai.notice) box.append(button('配置模型 API', '配置模型 API', () => post('configure')))
  }
  app.append(box)
}
function footer(text) {
  const bottom = el('footer')
  bottom.append(el('span', '', text))
  if (message.trusted) bottom.append(button('配置模型 API', '配置模型 API', () => post('configure')))
  if (message.type === 'journal') bottom.append(button('记录设置', '记录设置', () => post('openSettings')),
    button('清除记录', '清除开发记录', () => post('clear')))
  app.append(bottom)
}

function exercise() {
  const data = message.data
  const bar = header('题意说明', 'book')
  if (!data) { app.append(el('p', 'muted', '当前文件已关闭，或题面线索不足。请检查题目说明。')); return }
  bar.append(el('span', 'path', data.path), el('span', 'spacer'))
  aiActions(bar, true)
  app.append(el('h1', '', data.goal))
  if (data.needsAI && !ai.text) {
    app.append(el('p', 'muted', message.trusted ? '本地只识别出部分要求，可展开原题或用 AI 进一步解释。' : '本地只识别出部分要求，可展开原题。'))
  }
  assistance(true)
  if (data.rules.length) {
    const rules = el('section', 'rules')
    rules.append(el('h2', '', '规则与边界'))
    const list = el('ul')
    for (const rule of data.rules) list.append(el('li', '', rule))
    rules.append(list)
    app.append(rules)
  }
  if (data.parts.length) {
    const group = details('要实现的接口', 'parts', data.parts.length, true)
    group.append(el('p', 'muted note', '状态按当前函数体判断。已写代码仍需测试。'))
    for (const [index, part] of data.parts.entries()) {
      const row = el('div', 'part')
      const head = el('div', 'part-title')
      const jump = button(part.signature, '跳转到 ' + part.name, () => post('part', { index }), 'jump')
      jump.title = part.name + ' · 第 ' + part.line + ' 行'
      jump.append(icon('go'))
      head.append(jump, el('span', 'state ' + part.state, { written: '已写', stub: '待实现', partial: '未完成', contract: '接口' }[part.state]))
      row.append(head, el('div', 'part-text', part.description))
      group.append(row)
    }
    app.append(group)
  }
  if (data.incomplete) app.append(el('p', 'warning', '文件中有未完成的语句，部分接口可能未识别。'))
  if (data.examples.length) {
    const examples = details('示例与预期', 'examples', data.examples.length)
    examples.append(el('p', 'muted note', '来自题目文件，未运行。'))
    for (const [index, e] of data.examples.entries()) {
      const item = button(e.text, '跳转到示例第 ' + e.line + ' 行', () => post('example', { index }), 'example')
      item.prepend(el('span', 'number', String(e.line)))
      examples.append(item)
    }
    app.append(examples)
  }
  const source = details('原题与接口说明', 'statement')
  source.append(el('p', 'muted note', '模板中的完成状态可能已过时。'))
  if (data.statement) source.append(el('pre', 'source', data.statement))
  for (const p of data.parts) {
    if (p.doc && !data.statement.includes(p.doc)) source.append(el('strong', 'method', p.name), el('pre', 'source', p.doc))
  }
  app.append(source)
  footer('根据' + data.source + '识别 · 本地静态分析')
}

function formatTime(time) {
  return new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(time)
}
function atText(at) {
  return at.path + ' · 第 ' + at.line + ' 行'
}
function jump(at, name, cls = 'location', image) {
  return button(name || atText(at), '回到 ' + atText(at), () => post('jump', { index: at.index }), cls, image)
}
function section(title, key, items, open = false, empty) {
  const group = details(title, key, items.length, open)
  group.dataset.section = key
  if (!items.length) group.append(el('p', 'muted note', empty || '暂无记录。'))
  for (const entry of items) {
    const row = el('div', 'item')
    const text = el('div', 'entry')
    text.append(el('div', 'entry-text', entry.text))
    if (entry.detail) text.append(el('div', 'muted', entry.detail))
    row.append(text)
    if (entry.at) row.append(jump(entry.at))
    group.append(row)
  }
  app.append(group)
}

function notes() {
  const form = el('form', 'notes')
  form.append(el('h2', '', '补充项目记录'), el('p', 'muted', '每行一条。保存在本工作区，不会修改项目文件。'))
  for (const [key, title] of [['goal', '目标'], ['requirements', '需求'], ['issues', '未解决的问题'], ['next', '下一步']]) {
    const label = el('label', '', title)
    const input = el('textarea')
    input.name = key
    input.maxLength = 1200
    input.rows = 2
    input.value = draft[key]
    input.addEventListener('input', () => draft[key] = input.value)
    label.append(input)
    form.append(label)
  }
  const actions = el('div', 'actions')
  const save = el('button', 'primary', '保存补充')
  save.type = 'submit'
  actions.append(save, button('取消', '取消补充', () => { editing = false; render() }, 'secondary'))
  form.append(actions)
  form.addEventListener('submit', e => {
    e.preventDefault()
    editing = false
    post('save', { notes: draft })
  })
  app.append(form)
}

function journal() {
  const bar = header('开发记录', 'history')
  if (message.disabled) {
    app.append(el('p', 'muted', message.folder ? '当前工作区已暂停记录。' : '打开项目文件夹后即可自动保存开发记录。'))
    if (message.folder) app.append(button('记录设置', '记录设置', () => post('openSettings')), button('清除记录', '清除开发记录', () => post('clear')))
    return
  }
  const entries = [message.current, ...message.history]
  if (historyIndex >= entries.length) historyIndex = 0
  const current = entries[historyIndex], live = historyIndex === 0
  if (entries.length > 1) {
    const select = el('select')
    select.setAttribute('aria-label', '选择开发记录')
    for (const [i, entry] of entries.entries()) {
      const option = el('option', '', i === 0 ? '当前项目' : (i === 1 ? '上次 · ' : '') + formatTime(entry.time))
      option.value = String(i)
      select.append(option)
    }
    select.value = String(historyIndex)
    select.addEventListener('change', () => { historyIndex = Number(select.value); editing = false; render(); window.scrollTo(0, 0) })
    bar.append(select)
  }
  bar.append(el('span', 'spacer'))
  if (live && !editing) {
    bar.append(button('补充', '补充项目记录', () => {
      draft = { ...message.notes }
      editing = true
      render()
      app.querySelector('textarea').focus()
    }, 'secondary', 'pencil'))
    aiActions(bar, false)
  }
  if (editing) { notes(); return }
  const last = live && message.history[0] || current
  const where = last.resume
  const top = el('section', 'resume')
  if (where) {
    const prior = live && !!message.history.length
    top.append(el('div', 'muted', (prior ? '上次工作' : live ? '当前工作' : '历史记录') + ' · ' + formatTime(last.time)))
    const name = el('h1', '', where.name || where.path)
    top.append(name)
    const row = el('div', 'resume-row')
    row.append(el('span', 'muted', where.name ? atText(where) : '第 ' + where.line + ' 行'))
    const caption = prior ? '回到上次位置' : '返回工作位置'
    const go = jump(where, caption, 'primary', 'arrow')
    go.setAttribute('aria-label', caption)
    row.append(go)
    top.append(row)
    if (prior && last.next[0] && last.next[0].text !== current.next[0]?.text) top.append(el('p', 'previous', '当时的建议　' + last.next[0].text))
  } else {
    top.append(el('h1', '', '项目回顾'), el('p', 'muted', '在工作区的 Python 文件中编辑后，这里会保留工作位置。'))
  }
  app.append(top)
  if (live) assistance()
  if (current.scan) app.append(el('p', 'warning', current.scan))
  section('下一步建议', 'next', current.next, true)
  const edits = current.edits.map(e => ({ text: e.at.name || e.at.path, detail: formatTime(e.time), at: e.at }))
  section('最近修改', 'edits', edits, !!edits.length, '本项目还没有记录到 Python 编辑。')
  section('未解决的问题', 'issues', current.issues, current.issues.length > 0, '未检测到明确的问题标记。')
  section('尚未完成', 'pending', current.pending, current.pending.length > 0, '未发现未勾选的需求、待办注释或占位函数。')
  section('已完成', 'completed', current.completed, false, '暂无已勾选的任务或整组通过的测试。')
  section('已写代码，待验证', 'written', current.written)
  section('目标与需求', 'goals', [...current.goals, ...current.requirements], false, '暂无明确目标。可补充记录或完善 README。')
  section('程序架构', 'architecture', current.architecture)
  section('重要变量和数据结构', 'variables', current.variables)
  footer('本机工作区存储 · 保留最近 10 次记录')
}

function render() {
  const y = window.scrollY
  const focus = document.activeElement
  const editingField = focus?.tagName === 'TEXTAREA' ? { key: focus.name, a: focus.selectionStart, b: focus.selectionEnd } : undefined
  app.replaceChildren()
  if (message.type === 'exercise') exercise()
  else journal()
  if (editingField) {
    const next = app.querySelector('textarea[name="' + editingField.key + '"]')
    next?.focus({ preventScroll: true })
    next?.setSelectionRange(editingField.a, editingField.b)
  }
  window.scrollTo(0, y)
}
window.addEventListener('message', event => {
  const data = event.data
  if (data?.type === 'ai') {
    if (!message || message.ticket !== data.ticket) return
    ai = data
    hideAI = false
  } else if (data?.type === 'exercise' || data?.type === 'journal') {
    if (message && data.ticket < message.ticket) return
    if (data.disabled) { editing = false; draft = undefined }
    if (message?.data?.uri !== data.data?.uri) expanded.clear()
    message = data
    ai = data.ai || {}
    if (!ai.text) hideAI = false
  } else return
  render()
})
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && editing) { editing = false; render() }
})
vscode.postMessage({ type: 'ready' })
