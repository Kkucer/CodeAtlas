'use strict'
const vscode = acquireVsCodeApi()
const app = document.querySelector('#app')
const saved = vscode.getState() || {}
const panel = document.body.dataset.panel === 'true'
let mode = panel ? 'workflow' : saved.mode || 'all'
let pinned = saved.pinned
let current, lastActive, flowTarget, status = '', filter = ''
let core = [], showAll = false, fileOnly = !!saved.fileOnly
let nodes = new Map(), children = new Map(), incoming = new Map(), outgoing = new Map()
const folded = new Map(saved.folded || [])
const expanded = new Set()
let shown = 0, limit = 500

function el(tag, cls, text) {
  const element = document.createElement(tag)
  if (cls) element.className = cls
  if (text !== undefined) element.textContent = text
  return element
}

const shapes = {
  module: 'M3 1.5h6L13 5.5v9H3z M9 1.5v4h4 M5.5 8.5h5 M5.5 11h4',
  class: 'M8 1.5 14 5v6L8 14.5 2 11V5z M2 5l6 3.5L14 5 M8 8.5v6',
  function: 'M2 5l6-3.5L14 5 8 8.5z M2 5v6l6 3.5 6-3.5V5 M8 8.5v6 M5 3.25l6 3.5v3',
  field: 'M2 4h12v8H2z M5 4v8 M8 8h3',
  variable: 'M4 2H2v12h2 M12 2h2v12h-2 M5.5 8a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0',
  parameter: 'M2 8h12 M10 4l4 4-4 4 M2 4v8',
  down: 'M4 6l4 4 4-4', right: 'M6 4l4 4-4 4',
  focus: 'M2 6V2h4 M10 2h4v4 M14 10v4h-4 M6 14H2v-4 M5 8a3 3 0 1 0 6 0 3 3 0 1 0-6 0',
  collapse: 'M4 1.5l4 4 4-4 M4 14.5l4-4 4 4 M2 8h12',
  search: 'M11 11l3.5 3.5 M1.5 6.5a5 5 0 1 0 10 0 5 5 0 1 0-10 0',
  close: 'M3 3l10 10 M3 13 13 3',
  pin: 'M7 2h7v7l-2-2-4 4v3l-6-6h3l4-4z M5 11l-4 4',
  graph: 'M4 3v10 M4 8h6 M1.5 1.5h5v3h-5z M1.5 11.5h5v3h-5z M10 6h4v4h-4z',
  arrow: 'M8 1v13 M4 10l4 4 4-4',
  workflow: 'M8 1l3.5 3.5L8 8 4.5 4.5z M8 8v2H3v2 M8 10h5v2 M1 12h4v3H1z M11 12h4v3h-4z',
  back: 'M7 3L2 8l5 5 M2 8h12',
  expand: 'M2 6V2h4 M10 2h4v4 M14 10v4h-4 M6 14H2v-4 M10 6l4-4 M2 14l4-4',
  decision: 'M8 1l7 7-7 7-7-7z M8 5.5V8 M8 10.5h.01',
  loop: 'M3 6a5.5 5.5 0 0 1 10 0 M13 2v4H9 M13 10a5.5 5.5 0 0 1-10 0 M3 14v-4h4',
  result: 'M2 8h11 M9 4l4 4-4 4 M14 3v10',
  stop: 'M5 1.5h6l3.5 3.5v6L11 14.5H5L1.5 11V5z M8 4.5V9 M8 11.5h.01',
  step: 'M2 3h12v10H2z M5 6h6 M5 9h4',
  wait: 'M1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 1 0-13 0 M8 4v4l3 2',
  start: 'M4 2l9 6-9 6z', end: 'M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 1 0 0-13 M5 8l2 2 4-4',
  beaker: 'M5 2h6 M6 2v5l-4 6q0 1 1 1h10q1 0 1-1l-4-6V2 M5 9h6',
  spark: 'M6 3l1.6 4.4L12 9l-4.4 1.6L6 15l-1.6-4.4L0 9l4.4-1.6z M12 1v5 M9.5 3.5h5',
  fileCode: 'M5 4L1 8l4 4 M11 4l4 4-4 4 M9 2L7 14',
  save: 'M2 2h10l2 2v10H2z M5 2v4h6V2 M5 14V9h6v5',
  more: 'M2 8h1 M7.5 8h1 M13 8h1',
  edit: 'M2 11l9-9 3 3-9 9H2z M9 4l3 3',
  trash: 'M2 4h12 M6 4V2h4v2 M4 4l.5 10h7L12 4 M7 7v4 M9 7v4',
  failed: 'M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 1 0 0-13 M5.5 5.5l5 5 M10.5 5.5l-5 5',
  pending: 'M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 1 0 0-13 M5 8h6',
  go: 'M3 13L13 3 M5 3h8v8', zoomIn: 'M3 8h10 M8 3v10', zoomOut: 'M3 8h10'
}
function svg(tag, props) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', tag)
  for (const [name, value] of Object.entries(props)) s.setAttribute(name, value)
  return s
}
function icon(name) {
  const s = svg('svg', { viewBox: '0 0 16 16', class: 'icon ' + name, 'aria-hidden': 'true' })
  s.append(svg('path', { d: shapes[name] }))
  return s
}
function button(title, image, action, cls = 'tool') {
  const b = el('button', cls)
  b.title = title
  b.setAttribute('aria-label', title)
  if (image) b.append(icon(image))
  b.addEventListener('click', action)
  return b
}
function save() {
  const temporary = mode === 'overview' || mode === 'data'
  vscode.setState({ mode: temporary ? 'all' : mode, pinned: temporary ? undefined : pinned,
    fileOnly, folded: [...folded].filter(([id]) => nodes.has(id)) })
}
function group(map, id, item) {
  if (!map.has(id)) map.set(id, [])
  map.get(id).push(item)
}
function index(graph) {
  core = graph.core || []
  nodes = new Map()
  children = new Map()
  incoming = new Map()
  outgoing = new Map()
  for (const n of graph.nodes) {
    nodes.set(n.id, n)
    group(children, n.parent, n)
  }
  for (const edge of graph.edges) {
    group(incoming, edge.target, { id: edge.source, relation: edge.relation })
    group(outgoing, edge.source, { id: edge.target, relation: edge.relation })
  }
  if (!nodes.has(pinned)) pinned = undefined
}

function ownerOf(id, kinds) {
  let n = nodes.get(id)
  while (n && !kinds.includes(n.kind)) n = nodes.get(n.parent)
  return n
}
function moduleOf(id) {
  return ownerOf(id, ['module'])?.id
}

const header = el('header')
const bar = el('div', 'bar')
const modes = el('div', 'modes')
function leaveWorkflow() {
  workflow.observed = undefined
  workflow.invalidate()
  vscode.postMessage({type: 'leaveWorkflow'})
}
function switchMode(next, id) {
  if (mode === 'workflow' && next !== mode) leaveWorkflow()
  if (next === 'workflow' && !id) id = ownerOf(pinned, ['function', 'class'])?.id
  if (next === 'testing') {
    if (!id) id = pinned
    testing.stale = true
  }
  if (next === 'workflow') workflow.resetHistory()
  mode = next
  pinned = id
  expanded.clear()
  limit = 500
  clearSearch()
  render(true)
}
const all = button('项目整体架构', null, () => switchMode('all'), 'tab')
const local = button('当前位置的调用与依赖', null, () => switchMode('local'), 'tab')
all.textContent = '整体'
local.textContent = '局部'
const flowTab = button('查看函数或类的工作流程', null, () => switchMode('workflow'), 'tab')
flowTab.textContent = '流程'
const testTab = button('生成并运行 Python 测试', null, () => switchMode('testing'), 'tab')
testTab.textContent = '测试'
const transient = el('div', 'temporary-title')
const temporaryTitle = el('strong', 'panel-title')
transient.append(button('返回整体架构', 'back', () => switchMode('all')), temporaryTitle)
if (panel) modes.append(el('strong', 'panel-title', '工作流程'))
else modes.append(all, local, flowTab, testTab)
const searchButton = button('搜索符号或文件', 'search', () => {
  if (searchBar.hidden) {
    searchBar.hidden = false
    input.focus()
  } else {
    clearSearch()
    render()
    searchButton.focus()
  }
})
const collapse = button('全部折叠', 'collapse', () => {
  for (const id of children.keys()) if (id) folded.set(id, true)
  render()
  viewport.scrollTop = 0
})
const scope = button('仅显示当前文件', 'fileCode', () => {
  fileOnly = !fileOnly
  limit = 500
  reveal(current)
  render(true)
})
const locate = button('跟随编辑器', 'focus', () => {
  pinned = undefined
  clearSearch()
  reveal(current)
  render(true)
})
bar.append(modes, transient, el('div', 'spacer'))
if (panel) {
  const size = button('恢复原始比例', null, () => workflow.zoom(0), 'zoom-level')
  size.textContent = '100%'
  bar.append(button('缩小流程图', 'zoomOut', () => workflow.zoom(-1)), size,
    button('放大流程图', 'zoomIn', () => workflow.zoom(1)))
}
bar.append(searchButton, scope, collapse, locate)
const searchBar = el('div', 'searchbar')
searchBar.hidden = true
const input = el('input')
input.placeholder = '搜索符号或文件'
input.setAttribute('aria-label', input.placeholder)
input.addEventListener('input', () => {
  filter = input.value.trim().toLowerCase()
  limit = 500
  render()
  viewport.scrollTop = 0
})
function clearSearch() {
  searchBar.hidden = true
  input.value = filter = ''
}
searchBar.append(input, button('关闭搜索', 'close', () => {
  clearSearch()
  render()
  searchButton.focus()
}))
header.append(bar, searchBar)
const viewport = el('section', 'viewport')
const body = el('div', 'content')
const footer = el('footer')
const statusText = el('span', 'footer-status')
statusText.setAttribute('role', 'status')
footer.append(statusText)
viewport.append(body)
app.append(header, viewport, footer)
const workflow = new WorkflowView()
const testing = new TestingView()
const structure = new StructureView()
const navigation = new DiagramNavigation()
new ResizeObserver(() => testing.placeDetail()).observe(viewport)

const kinds = { module: '模块', class: '类', function: '函数', parameter: '参数', field: '属性', variable: '变量' }
const reverse = { '调用': '调用者', '读取': '读取者', '继承': '子类', '写入': '写入者', '导入': '导入方', '类型': '类型引用', '装饰': '被装饰' }
function describe(n) {
  return n.detail + '\n' + n.file + ':' + n.line
}
function row(n, opts = {}) {
  shown++
  const wrap = el('div', 'entry')
  const line = el('div', 'row')
  line.dataset.id = n.id
  wrap.append(line)
  if (opts.active) {
    line.classList.add('active')
    line.setAttribute('aria-current', 'location')
  } else if (opts.related) line.classList.add('related')
  if (opts.toggle) {
    const toggle = button((opts.open ? '折叠 ' : '展开 ') + n.name, opts.open ? 'down' : 'right', opts.toggle, 'toggle')
    toggle.setAttribute('aria-expanded', String(opts.open))
    line.append(toggle)
  } else line.append(el('span', 'toggle'))
  const openFlow = (mode === 'workflow' || mode === 'testing' || mode === 'data') && filter
  const jump = button(mode === 'testing' ? '测试 ' + n.name : mode === 'data' ? '查看 ' + n.name + ' 的数据流' :
    openFlow ? '查看 ' + n.name + ' 的工作流程' : '跳转到 ' + n.name + '，第 ' + n.line + ' 行', n.kind,
    () => mode === 'testing' ? testing.select(n.id) : mode === 'data' ? switchMode('data', n.id) :
      openFlow ? workflow.navigate(n.id) : vscode.postMessage({ type: 'jump', id: n.id }), 'jump')
  jump.title = describe(n)
  const name = el('span', 'name', n.name)
  if (n.kind === 'function') name.append(el('span', 'suffix', '()'))
  jump.append(name)
  if (opts.relation) jump.append(el('span', 'relation', opts.relation))
  else if (n.kind === 'module') jump.append(el('span', 'count', String(children.get(n.id)?.length || 0)))
  else jump.append(el('span', 'number', String(n.line)))
  line.append(jump)
  if (!openFlow && ['function', 'class'].includes(n.kind)) {
    line.append(button('查看 ' + n.name + ' 的工作流程', 'workflow', () => switchMode('workflow', n.id), 'inspect flow-action'))
  }
  if (!opts.center && !panel && mode !== 'testing') {
    line.append(button('以 ' + n.name + ' 为中心查看依赖', 'graph', () => switchMode('local', n.id), 'inspect'))
  }
  if (opts.context) {
    const parent = nodes.get(n.parent)
    const place = (parent && parent.kind !== 'module' ? parent.name + ' · ' : '') + n.file + ':' + n.line
    wrap.append(el('div', 'location', place))
  }
  return wrap
}

function reveal(id) {
  let n = nodes.get(id)
  while (n?.parent) {
    folded.set(n.parent, false)
    n = nodes.get(n.parent)
  }
}
function incomingLabel(item) {
  const n = nodes.get(item.id)
  if (item.relation === '调用' && ['variable', 'field'].includes(n?.kind)) return '接收结果'
  return reverse[item.relation]
}
function neighbors(id) {
  const result = new Map()
  for (const r of incoming.get(id) || []) result.set(r.id, incomingLabel(r))
  for (const r of outgoing.get(id) || []) result.set(r.id, r.relation)
  result.delete(id)
  return result
}
function tree() {
  const near = neighbors(current)
  const files = children.get(undefined) || []
  const activeFile = moduleOf(current)
  const single = fileOnly && activeFile
  const large = !single && files.length > 12 && core.length
  let roots = single ? [nodes.get(activeFile)] : files
  if (large && !showAll) {
    const selection = new Set([activeFile, ...core].filter(Boolean))
    for (const id of near.keys()) {
      if (selection.size >= 12) break
      selection.add(moduleOf(id))
    }
    roots = files.filter(n => selection.has(n.id))
  }
  if (large) {
    const line = el('div', 'core-bar')
    const toggle = button(showAll ? '只看核心结构' : '显示全部文件', null, () => {
      showAll = !showAll
      limit = 500
      render(true)
    }, 'text-link')
    toggle.textContent = toggle.title
    line.append(el('span', '', (showAll ? '全部' : '核心') + ' · ' + roots.length + ' / ' + files.length), toggle)
    body.append(line)
  }
  const closedByDefault = n => n.kind === 'module' ? roots.length > 5 : n.kind !== 'class'
  const isClosed = n => folded.get(n.id) ?? closedByDefault(n)
  // Carry an indication of hidden connections up to the nearest visible ancestor.
  const hidden = new Set()
  for (const id of near.keys()) {
    let parent = nodes.get(nodes.get(id)?.parent)
    while (parent && parent.id !== current) {
      if (isClosed(parent)) hidden.add(parent.id)
      parent = nodes.get(parent.parent)
    }
  }
  function branch(n) {
    const list = children.get(n.id) || []
    const closed = isClosed(n)
    const toggle = list.length ? () => {
      folded.set(n.id, !closed)
      render()
    } : undefined
    const wrap = row(n, { active: n.id === current, related: near.has(n.id) || hidden.has(n.id),
      relation: near.get(n.id) || (hidden.has(n.id) ? '含关联' : ''), open: !closed, toggle })
    if (list.length && !closed) {
      const group = el('div', 'branch')
      const visible = visibleChildren(n.id, list)
      for (const child of visible) {
        if (shown >= limit && !path.has(child.id)) continue
        group.append(branch(child))
      }
      if (visible.length < list.length && shown < limit) {
        group.append(showChildren(n.id, list.length))
      }
      wrap.append(group)
    }
    return wrap
  }
  // Always keep the editor's path visible, even in one very large file.
  const path = new Set()
  for (let n = nodes.get(current); n; n = nodes.get(n.parent)) path.add(n.id)
  function visibleChildren(id, list) {
    if (list.length <= 30 || expanded.has(id)) return list
    let related = 0
    return list.filter((node, i) => i < 15 || path.has(node.id) || (near.has(node.id) && ++related <= 10))
  }
  function showChildren(id, count) {
    const more = button('显示全部 ' + count + ' 项', null, () => { expanded.add(id); render() }, 'text-link more-items')
    more.textContent = more.title
    return more
  }
  for (const n of roots) {
    if (shown >= limit && !path.has(n.id)) continue
    body.append(branch(n))
  }
  body.classList.toggle('wired', near.size > 0)
}

// Route only the active node's links through the right margin of the tree.
function drawLinks() {
  body.querySelector('.links')?.remove()
  if (!body.classList.contains('wired')) return
  const active = body.querySelector('.active')
  if (!active) return
  const targets = [...body.querySelectorAll('.related')]
  const y = n => (n.getBoundingClientRect().top - body.getBoundingClientRect().top) / navigation.scale + n.offsetHeight / 2
  const start = y(active)
  const links = svg('svg', { width: 19, height: body.offsetHeight, class: 'links', 'aria-hidden': 'true' })
  for (const node of targets) {
    const end = y(node)
    const radius = Math.min(7, Math.abs(end - start) / 2)
    const sign = Math.sign(end - start)
    links.append(svg('path', { d: 'M0 ' + start + ' H6 q' + radius + ' 0 ' + radius + ' ' + sign * radius +
      ' V' + (end - sign * radius) + ' q0 ' + sign * radius + ' ' + -radius + ' ' + sign * radius + ' H2' }))
    links.append(svg('circle', { cx: 2, cy: end, r: 2 }))
  }
  if (targets.length) links.append(svg('circle', { cx: 2, cy: start, r: 2.8 }))
  body.append(links)
}
new ResizeObserver(drawLinks).observe(body)

function localGraph(focus) {
  const center = nodes.get(focus)
  const incomingEdges = incoming.get(focus) || []
  const outgoingEdges = outgoing.get(focus) || []
  const members = children.get(focus) || []
  const pin = button(pinned ? '取消固定，跟随编辑器' : '固定当前节点', 'pin', () => {
    pinned = pinned ? undefined : focus
    render(true)
  }, 'pin-button')
  pin.append(document.createTextNode(pinned ? '已固定' : '跟随编辑器'))
  pin.setAttribute('aria-pressed', String(!!pinned))
  body.append(pin)
  function group(title, items, up) {
    if (!items.length) return
    const box = el('div', 'flow')
    const heading = el('div', 'heading', title + ' · ' + items.length)
    box.append(heading)
    function step(item, trail) {
      const n = nodes.get(item.id)
      const loop = trail.includes(item.id)
      const key = JSON.stringify([title, ...trail, item.id, item.relation])
      const next = (up ? incoming : outgoing).get(item.id) || []
      const open = expanded.has(key)
      const toggle = next.length && !loop && trail.length < 6 ? () => {
        if (open) expanded.delete(key)
        else expanded.add(key)
        render()
      } : undefined
      const wrap = row(n, { related: true, relation: loop ? '循环' : up ? incomingLabel(item) : item.relation,
        context: true, open, toggle })
      if (open && toggle) {
        const branch = el('div', 'branch')
        for (const child of next) {
          if (shown >= limit) break
          branch.append(step(child, [...trail, item.id]))
        }
        wrap.append(branch)
      }
      return wrap
    }
    const key = JSON.stringify([focus, title])
    const grouped = items.length > 16 && !expanded.has(key)
    for (const item of grouped ? items.slice(0, 10) : items) {
      if (shown >= limit) break
      box.append(step(item, [focus]))
    }
    if (grouped) {
      const more = button('显示全部 ' + items.length + ' 个' + title, null, () => {
        expanded.add(key)
        render()
      }, 'text-link more-items')
      more.textContent = more.title
      box.append(more)
    }
    body.append(box)
  }
  function arrow() {
    const join = el('div', 'join')
    join.append(icon('arrow'))
    body.append(join)
  }
  if (incomingEdges.length) {
    group('上游引用', incomingEdges, true)
    arrow()
  }
  const hero = row(center, { active: true, center: true, context: true })
  hero.classList.add('center')
  body.append(hero)
  if (outgoingEdges.length) {
    arrow()
    group('下游依赖', outgoingEdges, false)
  }
  if (members.length) {
    group('包含', members.map(n => ({ id: n.id, relation: kinds[n.kind] })), false)
  }
  if (!members.length && !incomingEdges.length && !outgoingEdges.length) {
    body.append(el('div', 'hint', '暂未找到项目内的直接依赖或引用。'))
  }
}

function render(scroll = false) {
  if (mode === 'workflow' && !flowTarget && !ownerOf(pinned, ['function','class']) && !panel) {
    leaveWorkflow()
    mode = 'all'
    pinned = undefined
    clearSearch()
  }
  const previous = document.activeElement
  const id = previous?.closest('.row')?.dataset.id
  const testScroll = !scroll && mode === 'testing' ? testing.remember() : undefined
  const position = viewport.scrollTop
  const left = viewport.scrollLeft
  const focus = pinned || (mode === 'workflow' ? flowTarget : current) || nodes.keys().next().value
  const temporary = mode === 'overview' || mode === 'data'
  transient.hidden = !temporary
  modes.hidden = temporary
  temporaryTitle.textContent = mode === 'overview' ? '项目概括' : '数据流图'
  flowTab.hidden = !flowTarget && !ownerOf(pinned, ['function', 'class'])
  searchButton.hidden = locate.hidden = mode === 'overview'
  scope.hidden = mode !== 'all' || !!filter || (children.get(undefined)?.length || 0) < 2
  scope.disabled = !current
  scope.title = fileOnly ? '显示整个项目' : '仅显示当前文件'
  scope.setAttribute('aria-label', scope.title)
  scope.setAttribute('aria-pressed', String(fileOnly && !!current))
  all.setAttribute('aria-pressed', String(mode === 'all'))
  local.setAttribute('aria-pressed', String(mode === 'local'))
  flowTab.setAttribute('aria-pressed', String(mode === 'workflow'))
  testTab.setAttribute('aria-pressed', String(mode === 'testing'))
  if (panel) {
    modes.firstChild.textContent = mode === 'testing' ? '函数测试' : '工作流程'
    for (const control of bar.querySelectorAll('.zoom-level,.tool:has(.zoomIn),.tool:has(.zoomOut)')) control.hidden = mode === 'testing'
  }
  navigation.apply()
  input.placeholder = mode === 'workflow' ? '搜索类或函数' : '搜索符号或文件'
  collapse.hidden = mode !== 'all' || !!filter
  locate.disabled = !current
  body.className = 'content'
  body.replaceChildren()
  shown = 0
  if (!nodes.size) {
    if (status) body.append(el('div', 'hint', status))
    else {
      const empty = el('div', 'empty')
      empty.append(icon('graph'), el('strong', '', '还没有 Python 文件'),
        el('p', '', '打开 .py 文件或包含 Python 代码的文件夹，即可查看架构。'))
      body.append(empty)
    }
  } else if (filter) {
    for (const n of nodes.values()) {
      if (shown >= limit) break
      if (mode === 'testing' && !testing.testable(n)) continue
      if (mode === 'workflow' && !['class', 'function'].includes(n.kind)) continue
      if (mode === 'data' && !['module', 'class', 'function'].includes(n.kind)) continue
      if (n.name.toLowerCase().includes(filter)) body.append(row(n, { context: true, active: n.id === current }))
    }
    if (!shown) body.append(el('div', 'hint', '没有匹配的符号或文件'))
  } else if (temporary) structure.render(focus)
  else if (mode === 'testing') testing.render(focus)
  else if (mode === 'workflow') workflow.render(focus)
  else if (mode === 'local') localGraph(focus)
  else tree()
  if (shown >= limit) {
    const more = button('显示更多节点', null, () => { limit += 500; render() }, 'more')
    more.textContent = '显示更多节点'
    body.append(more)
  }
  statusText.textContent = status || (filter ? shown + ' 个匹配项' : temporary ? structure.summary :
    mode === 'testing' ? testing.summary : mode === 'workflow' ? workflow.summary :
    mode === 'all' && fileOnly && current ? '当前文件 · ' + nodes.get(moduleOf(current))?.name :
    (children.get(undefined)?.length || 0) + ' 个文件　' + (nodes.size - (children.get(undefined)?.length || 0)) + ' 个符号')
  statusText.title = statusText.textContent
  viewport.scrollTop = scroll && (temporary || ['workflow','testing'].includes(mode)) ? 0 : position
  viewport.scrollLeft = scroll ? 0 : left
  if (testScroll) testing.restore(testScroll)
  if (id && previous.className) {
    const line = [...body.querySelectorAll('.row')].find(r => r.dataset.id === id)
    line?.querySelector('button.' + [...previous.classList].join('.'))?.focus({ preventScroll: true })
  }
  if (scroll && !filter) body.querySelector('.active')?.scrollIntoView({ block: 'nearest' })
  drawLinks()
  if (mode === 'workflow' && !filter) workflow.afterRender(scroll)
  if (mode === 'data' && !filter) structure.highlight(scroll)
  save()
}

document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && mode !== 'overview') {
    e.preventDefault()
    searchBar.hidden = false
    input.focus()
    input.select()
  }
  if (e.key === 'Escape' && searchBar.hidden && ['overview','data'].includes(mode)) {
    switchMode('all')
    return
  }
  if (e.key === 'Escape' && !searchBar.hidden) {
    clearSearch()
    render()
    searchButton.focus()
  }
  if (e.target === input) return
  const entry = e.target.closest('.row')
  if (!entry) return
  const rows = [...body.querySelectorAll('.row')]
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    e.preventDefault()
    rows[rows.indexOf(entry) + (e.key === 'ArrowUp' ? -1 : 1)]?.querySelector('.jump')?.focus()
  }
  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    const toggle = entry.querySelector('button.toggle')
    if (toggle?.getAttribute('aria-expanded') === String(e.key === 'ArrowLeft')) toggle.click()
  }
})

window.addEventListener('message', event => {
  const msg = event.data
  if (msg?.type === 'testing') return testing.receive(msg)
  if (msg?.type === 'workflow') return workflow.receive(msg)
  if (msg?.type === 'data' || msg?.type === 'overview') return structure.receive(msg)
  if (msg?.type !== 'update') return
  if (msg.graph) {
    index(msg.graph)
    workflow.observed = undefined
    workflow.invalidate()
    structure.invalidate()
    testing.stale = true
  }
  workflow.cursor = msg.cursor
  current = msg.current
  const previousTarget = flowTarget
  flowTarget = msg.flowTarget || ownerOf(current, ['function','class'])?.id
  const changed = current !== lastActive
  if (changed) {
    reveal(current)
    if (!pinned) expanded.clear()
    lastActive = current
  }
  if (msg.overview || msg.data) {
    if (mode === 'workflow') leaveWorkflow()
    mode = msg.overview ? 'overview' : 'data'
    pinned = undefined
    structure.invalidate()
    clearSearch()
  } else if (msg.testing) {
    if (mode === 'workflow') leaveWorkflow()
    mode = 'testing'
    pinned = msg.focus || current
    testing.stale = true
    clearSearch()
  } else if (msg.workflow) {
    workflow.observed = undefined
    mode = 'workflow'
    pinned = msg.focus && (panel || msg.focus !== current) ? msg.focus : undefined
    workflow.resetHistory()
    clearSearch()
  } else if (msg.local && !panel) {
    if (mode === 'workflow') leaveWorkflow()
    mode = 'local'
    pinned = msg.focus !== current ? msg.focus : undefined
    clearSearch()
  }
  if (changed || previousTarget !== flowTarget || msg.graph || msg.local || msg.workflow || msg.testing || msg.data || msg.overview || status !== msg.status) {
    status = msg.status
    render((changed && !pinned && mode !== 'overview') || msg.local || msg.workflow || msg.testing || msg.overview || msg.data)
  } else if (mode === 'workflow' && !filter) workflow.highlight(true)
  else if (mode === 'data' && !filter) structure.highlight(true)
})
vscode.postMessage({ type: 'ready' })
