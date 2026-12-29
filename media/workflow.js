'use strict'

// This script is loaded before graph.js and uses its shared VS Code controls.
class WorkflowView {
  sequence = 0
  ticket = 0
  history = []
  sections = new Map()
  folds = new Set()
  summary = ''
  scale = 1
  diagrams = []
  targets = []

  constructor() {
    new ResizeObserver(() => this.schedule()).observe(body)
    viewport.addEventListener('keydown', e => {
      if (!e.target.closest('.wf-diagram') || !['ArrowUp', 'ArrowDown'].includes(e.key)) return
      const steps = [...body.querySelectorAll('.wf-jump')]
      const i = steps.indexOf(e.target)
      if (i < 0) return
      e.preventDefault()
      steps[i + (e.key === 'ArrowUp' ? -1 : 1)]?.focus()
    })
  }

  resetHistory() {
    this.history = []
    this.restore = undefined
  }

  invalidate() {
    this.sequence++
    this.pending = undefined
    // Keep the last diagram in place while an edit to the same symbol is indexed.
    this.stale = true
    this.history = this.history.filter(h => nodes.has(h.id))
  }

  navigate(id, back = false) {
    if (!nodes.has(id)) return
    if (this.id && id !== this.id && !back && nodes.has(this.id)) {
      this.history.push({ id: this.id, top: viewport.scrollTop, left: viewport.scrollLeft })
      if (this.history.length > 40) this.history.shift()
    }
    pinned = id
    clearSearch()
    render(true)
  }

  zoom(delta) {
    navigation.zoom(delta)
  }

  receive(msg) {
    if (msg.sequence !== this.sequence || !this.pending) return
    this.pending = undefined
    this.ticket = msg.ticket
    this.stale = false
    this.data = msg.data || null
    if (mode === 'workflow' && !filter) render()
  }

  render(focus) {
    const node = ownerOf(focus, ['function', 'class'])
    if (!node) {
      this.summary = '请选择函数、方法或类'
      body.append(el('div', 'hint', this.summary))
      return
    }
    if (this.id !== node.id) {
      this.invalidate()
      this.id = node.id
      this.data = undefined
      this.firstRender = true
    }
    body.classList.add('workflow-view')
    this.diagrams = []
    this.targets = []
    if (this.stale && !this.pending) {
      this.pending = ++this.sequence
      vscode.postMessage({ type: 'workflow', id: node.id, sequence: this.pending })
    }
    if (this.data === undefined) {
      this.summary = '正在分析流程…'
      body.append(el('div', 'hint', this.summary))
      return
    }
    if (!this.data) {
      this.summary = '请重新选择函数或类'
      body.append(el('div', 'hint', this.summary))
      return
    }
    this.toolbar(node)
    const info = this.data
    if (this.observed) this.testHeader()
    if (info.incomplete) body.append(el('p', 'wf-note', '部分语句尚未写完，当前只显示可识别的路径。'))
    if (info.kind === 'class') this.classView(info)
    else {
      for (const section of info.sections) this.diagram(section)
    }
    if (info.truncated) body.append(el('p', 'wf-note', '流程过长，已省略部分步骤。可单独查看某个方法。'))
    this.summary = '静态流程　' + (info.kind === 'class'
      ? info.sections.filter(s => s.category !== 'class').length + ' 个方法'
      : this.targets.length + ' 个步骤')
    if (this.observed?.id === node.id) this.markTrace(this.observed.report)
  }

  testHeader() {
    const {id,name,top,report} = this.observed
    const banner = el('div','wf-test')
    const back = button('返回测试用例','back',()=>{
      switchMode('testing',id)
      viewport.scrollTop = top
    },'wf-link')
    back.append(el('span','','返回测试'))
    const state = {pass:'通过',fail:'失败',observed:'待确认',error:'错误'}[report.status]
    banner.append(back,el('span','wf-case',name+' · '+state))
    if (id === this.id) {
      const sample = testing.data?.samples[this.observed.index]
      if (sample) {
        const brief = value => {
          const text = JSON.stringify(value) ?? '不存在'
          return text.length>65 ? text.slice(0,64)+'…' : text
        }
        const input = sample.args.map(brief).concat(Object.entries(sample.kwargs || {}).map(([k,v])=>k+'='+brief(v)))
        const call = this.data.name+'('+input.join(', ')+')'
        banner.append(el('code','wf-checked-call',call.length>90?call.slice(0,89)+'…':call))
        const first = report.differences?.[0]
        if (first) banner.append(el('code','wf-mismatch',first.path+'　预期 '+brief(first.expected)+'，实际 '+brief(first.actual)))
      }
      const note = (report.truncated?'只标记最近 80 步。':'')+'按行标记执行顺序，同一行内的分支无法区分。'
      banner.append(el('div','wf-note',note))
    }
    body.append(banner)
  }

  markTrace(report) {
    // A Python line event can correspond to several statements or both arms of a ternary.
    // Annotate the line just once, without inferring which of those expressions ran.
    const visits = new Map()
    for (const [i,line] of report.trace.entries()) {
      const entry = visits.get(line) || {order:i+1,count:0}
      entry.count++
      entry.changes = report.changes?.[i]
      visits.set(line,entry)
    }
    for (const {node,step} of this.targets) {
      const visit = visits.get(step.line)
      if (!visit || step.uri !== testing.data?.target.uri) continue
      visits.delete(step.line)
      node.classList.add('wf-executed')
      const mark = el('span','wf-visit','第 '+visit.order+' 步'+(visit.count>1?' · 共 '+visit.count+' 次':''))
      const jump = node.querySelector('.wf-jump')
      if (jump) {
        jump.querySelector('.wf-label .spacer').after(mark)
        if (visit.changes?.length) jump.append(el('code','wf-changes',visit.changes.join('　')))
      } else node.append(mark)
    }
    this.summary = '执行记录　'+(report.truncated?'最近 ':'')+report.trace.length+' 步'
  }

  toolbar(node) {
    const tools = el('div', 'wf-tools')
    if (this.history.length) {
      const prev = this.history.at(-1)
      tools.append(button('返回 ' + nodes.get(prev.id)?.name, 'back', () => {
        this.restore = this.history.pop()
        this.navigate(this.restore.id, true)
      }))
    }
    const title = button('跳转到 ' + this.data.name + ' 的定义', node.kind,
      () => vscode.postMessage({ type: 'jump', id: node.id }), 'wf-title')
    title.append(el('span', 'name', this.data.name))
    title.title = describe(node)
    tools.append(title)
    if (this.data.parent) {
      const parent = this.data.parent
      tools.append(button('查看 ' + parent.name + ' 的完整流程', nodes.get(parent.id)?.kind || 'class',
        () => this.navigate(parent.id)))
    }
    const pin = button(pinned ? '取消固定，跟随编辑器' : '固定这个流程', 'pin', () => {
      pinned = pinned ? undefined : node.id
      render(false)
    })
    pin.setAttribute('aria-pressed', String(!!pinned))
    tools.append(pin)
    if (!panel) tools.append(button('在编辑区展开流程图', 'expand', () => vscode.postMessage({ type: 'expand', id: node.id })))
    body.append(tools)
  }

  link(target) {
    const b = button('查看 ' + target.name + ' 的流程', null, () => this.navigate(target.id), 'wf-link')
    b.append(el('span', 'name', target.name), icon('go'))
    return b
  }

  callLink(target, from) {
    if (target.id !== this.sectionId) return this.link(target)
    const entry = this.entry
    this.sectionLinks.push({from, to:entry, type:'recursion'})
    const back = button('递归调用，回到 ' + target.name + ' 的入口', 'loop', () => {
      entry.scrollIntoView({block:'nearest'})
      entry.focus({preventScroll:true})
    }, 'wf-link')
    back.append(el('span','name','递归 · ' + target.name))
    return back
  }

  classView(info) {
    if (info.bases.length) {
      const list = el('div', 'wf-bases', '继承自')
      for (const target of info.bases) list.append(this.link(target))
      body.append(list)
    }
    for (const [category, title] of [['class', '定义类时'], ['construct', '创建实例时'], ['method', '方法入口']]) {
      const sections = info.sections.filter(s => s.category === category)
      if (!sections.length && category !== 'construct') continue
      body.append(el('div', 'wf-heading', title))
      if (!sections.length) {
        body.append(el('div', 'wf-note', '未找到可展开的构造方法。'))
        continue
      }
      for (const s of sections) {
        const wrap = el('section', 'wf-method')
        const name = s.category === 'class' ? '类体' : s.name + '()'
        const open = this.sections.get(s.id) ?? (s.category !== 'method' || s.id === current || sections.length === 1)
        const head = el('div', 'wf-method-bar')
        const toggle = button((open ? '折叠 ' : '展开 ') + name, open ? 'down' : 'right', () => {
          this.sections.set(s.id, !open)
          this.redrawAt(toggle)
        }, 'wf-method-toggle')
        toggle.setAttribute('aria-expanded', String(open))
        toggle.append(el('span', 'name', name), el('span', 'number', String(s.line)))
        toggle.title = s.signature
        head.append(toggle)
        if (s.id !== info.id) head.append(button('单独查看 ' + name, 'workflow', () => this.navigate(s.id)))
        wrap.append(head)
        if (s.inherited) wrap.append(el('div', 'wf-note', '继承自 ' + s.inherited))
        body.append(wrap)
        if (open) this.diagram(s, wrap)
      }
    }
    if (!info.sections.length) body.append(el('div', 'wf-note', '这个类还没有独立的执行步骤。'))
  }

  redrawAt(toggle) {
    const old = toggle.getBoundingClientRect().top
    const index = [...body.querySelectorAll('[aria-expanded]')].indexOf(toggle)
    render()
    const next = body.querySelectorAll('[aria-expanded]')[index]
    if (next) {
      viewport.scrollTop += next.getBoundingClientRect().top - old
      next.focus({preventScroll: true})
    }
  }

  diagram(section, parent = body) {
    const diagram = el('div', 'wf-diagram')
    const links = []
    this.diagrams.push({ diagram, links })
    const start = button('跳转到 ' + section.name + ' 的定义', 'start', () =>
      vscode.postMessage({type: 'jump', id: section.id}), 'wf-start')
    start.append(el('span', 'wf-signature', section.signature))
    start.title = section.file + ':' + section.line
    diagram.append(start)
    this.sectionId = section.id
    this.sectionLinks = links
    this.entry = start
    const tails = this.stack(section.steps, diagram, [start], links)
    if (section.end) {
      const end = el('div', 'wf-end')
      end.append(icon('end'), el('span', '', section.end))
      diagram.append(end)
      for (const from of tails) links.push({from, to: end})
    }
    if (section.doc) parent.append(el('div', 'wf-doc', section.doc))
    parent.append(diagram)
  }

  stack(steps, container, tails, links, loop) {
    for (const [offset, step] of steps.entries()) {
      const item = this.step(step)
      for (const from of tails) links.push({from, to: item})
      container.append(item)
      if (step.kind === 'continue' && loop) links.push({from:item, to:loop.item, type:'repeat', fork:loop.fork})
      if (step.kind === 'break' && loop) loop.breaks.push(item)
      tails = step.closes ? [] : [item]
      if (!step.lanes?.length) continue
      const fork = el('div', 'wf-fork')
      fork.dataset.count = step.lanes.length
      container.append(fork)
      const returns = []
      const innerLoop = {item, fork, breaks:[]}
      const cleanup = step.kind === 'guard' && steps[offset + 1]?.kind === 'cleanup'
      for (const [i, lane] of step.lanes.entries()) {
        const arm = el('div', 'wf-arm')
        fork.append(arm)
        const key = JSON.stringify([this.id, step.index, lane.label, i])
        const open = !this.folds.has(key)
        const badge = lane.steps.length ? button((open ? '折叠分支 ' : '展开分支 ') + lane.label, open ? 'down' : 'right', () => {
          if (open) this.folds.add(key)
          else this.folds.delete(key)
          this.redrawAt(badge)
        }, 'wf-badge') : el('div', 'wf-badge')
        if (lane.steps.length) badge.setAttribute('aria-expanded', String(open))
        badge.append(el('span', '', lane.label + (lane.steps.length ? '' : ' · 继续')))
        if (!open) badge.append(el('span', 'wf-fold-count', '共 ' + lane.steps.length + ' 步'))
        const head = el('div', 'wf-lane-head')
        head.append(badge)
        if (lane.header) {
          const h = lane.header
          const go = button('跳转到第 ' + h.line + ' 行，' + h.code, null,
            () => vscode.postMessage({type:'step', ticket:this.ticket, index:h.index}), 'wf-lane-line')
          go.textContent = String(h.line)
          head.append(go)
          this.targets.push({step:h, node:head})
        }
        arm.append(head)
        for (const dest of lane.header?.links || []) head.append(this.callLink(dest, head))
        links.push({from: item, to: head, type: 'split', fork})
        const targetLoop = lane.repeat ? innerLoop : loop
        let exits = open ? this.stack(lane.steps, arm, [head], links, targetLoop) : lane.steps.at(-1)?.closes ? [] : [head]
        if (cleanup && !exits.length) exits = [arm.lastElementChild]
        if (lane.repeat) {
          for (const exit of exits) links.push({from: exit, to: item, type: 'repeat', fork})
        } else returns.push(...exits)
      }
      tails = []
      if ((returns.length || innerLoop.breaks.length) && !step.closes) {
        const join = el('div', 'wf-join')
        join.setAttribute('aria-hidden', 'true')
        container.append(join)
        for (const from of returns) links.push({from, to: join, type: 'join', fork})
        for (const from of innerLoop.breaks) links.push({from, to:join, type:'escape', fork})
        tails.push(join)
      }
    }
    return tails
  }

  step(step) {
    const icons = { branch: 'decision', loop: 'loop', guard: 'decision', return: 'result', raise: 'stop',
      break: 'result', continue: 'loop', call: 'function', await: 'wait', yield: 'wait', define: 'workflow' }
    const node = el('div', 'wf-step')
    node.dataset.kind = step.kind
    const b = button('第 ' + step.line + ' 行，' + step.label + '，' + step.code, null, () => {
      vscode.postMessage({type: 'step', ticket: this.ticket, index: step.index})
    }, 'wf-jump')
    b.title = step.code + '\n跳转到第 ' + step.line + ' 行'
    const label = el('span', 'wf-label')
    label.append(icon(icons[step.kind] || 'step'), el('span', '', step.label),
      el('span', 'spacer'), el('span', 'wf-line', String(step.line)))
    b.append(label, el('code', 'wf-code', step.code))
    node.append(b)
    if (step.links.length) {
      const links = el('div', 'wf-targets')
      for (const target of step.links) links.append(this.callLink(target, node))
      node.append(links)
    }
    this.targets.push({ node, step })
    return node
  }

  highlight(scroll) {
    const c = this.cursor
    let active
    if (c) {
      const candidates = this.targets.filter(({step: s}) => s.uri === c.uri && s.line <= c.line && c.line <= s.endLine)
      active = candidates.find(({step: s}) => s.from <= c.offset && c.offset < s.to)?.node || candidates[0]?.node
    }
    if (this.active === active) return
    this.active?.removeAttribute('aria-current')
    this.active = active
    active?.setAttribute('aria-current', 'step')
    if (scroll && !pinned) active?.scrollIntoView({block: 'nearest', inline:'nearest'})
  }

  afterRender(scroll) {
    this.schedule()
    this.highlight(scroll || this.firstRender)
    if (!this.data) return
    this.firstRender = false
    if (this.restore) {
      viewport.scrollTo(this.restore.left, this.restore.top)
      this.restore = undefined
    }
  }

  schedule() {
    if (mode !== 'workflow' || this.frame) return
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined
      if (mode !== 'workflow' || filter) return
      for (const chart of this.diagrams) drawWorkflow(chart, this.scale)
    })
  }
}

function drawWorkflow({diagram, links}, scale) {
  diagram.querySelector('.wf-wires')?.remove()
  const rect = diagram.getBoundingClientRect()
  if (!rect.width) return
  const surface = svg('svg', {class: 'wf-wires', width: diagram.offsetWidth, height: diagram.offsetHeight,
    'aria-hidden': 'true'})
  function box(node) {
    const r = node.getBoundingClientRect()
    const l = (r.left - rect.left) / scale, t = (r.top - rect.top) / scale
    const w = r.width / scale, h = r.height / scale
    return {l, t, r: l+w, b: t+h, x:l+w/2, y:t+h/2}
  }
  for (const {from, to, type, fork} of links) {
    const a = box(from), b = box(to)
    const f = fork && box(fork)
    const wide = fork && getComputedStyle(fork).getPropertyValue('--parallel').trim() === 'yes'
    let d, arrow
    if (type === 'split' && !wide) {
      d = 'M' + a.x + ' ' + a.b + ' v8 H' + (f.l+4) + ' V' + b.y + ' H' + (b.l-2)
      arrow = 'M' + (b.l-6) + ' ' + (b.y-3) + ' l4 3 -4 3'
    } else if (type === 'join' && !wide) {
      d = 'M' + a.x + ' ' + a.b + ' v7 H' + (f.r-4) + ' V' + b.y + ' H' + b.x
    } else if (type === 'escape') {
      const right = wide ? box(fork.firstElementChild).r + 16 : f.r - 4
      d = 'M' + a.x + ' ' + a.b + ' v7 H' + right + ' V' + b.y + ' H' + b.x
      if (Math.abs(right - b.x) >= 8) {
        const dx = right > b.x ? 4 : -4
        arrow = 'M' + (b.x+dx*2) + ' ' + (b.y-3) + ' l' + -dx + ' 3 ' + dx + ' 3'
      }
    } else if (type === 'recursion') {
      d = 'M' + a.x + ' ' + a.b + ' v6 H2 V' + b.y + ' H' + (b.l-1)
      arrow = 'M' + (b.l-5) + ' ' + (b.y-3) + ' l4 3 -4 3'
    } else if (type === 'repeat') {
      const right = wide ? box(fork.firstElementChild).r + 7 : f.r - 10
      d = 'M' + a.x + ' ' + a.b + ' v7 H' + right + ' V' + (a.t < f.t ? a.t : f.t-4) +
        ' H' + (b.r+5) + ' V' + b.y + ' H' + (b.r+1)
      arrow = 'M' + (b.r+5) + ' ' + (b.y-3) + ' l-4 3 4 3'
    } else {
      const mid = type === 'split' ? (a.b+f.t)/2 : type === 'join' ? (f.b+b.t)/2 : (a.b+b.t)/2
      d = 'M' + a.x + ' ' + a.b + ' V' + mid + ' H' + b.x + ' V' + (type === 'join' ? b.y : b.t-2)
      if (type !== 'join') arrow = 'M' + (b.x-3) + ' ' + (b.t-6) + ' l3 4 3 -4'
    }
    surface.append(svg('path', { d, class: type || 'next' }))
    if (arrow) surface.append(svg('path', {d: arrow, class:'arrowhead'}))
  }
  diagram.append(surface)
}
