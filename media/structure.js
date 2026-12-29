'use strict'

// These controls share the scroll container used by the tree and workflows.
// A drag must never also activate the source link under the pointer.
class DiagramNavigation {
  scales = new Map()
  scale = 1
  constructor() {
    new ResizeObserver(() => {
      if (this.scale > 1) body.style.minWidth = viewport.clientWidth + 'px'
    }).observe(viewport)
    if (!panel) {
      this.controls = el('div', 'diagram-zoom')
      const size = button('恢复原始比例', null, () => this.zoom(0), 'zoom-level')
      this.controls.append(button('缩小图表', 'zoomOut', () => this.zoom(-1)), size,
        button('放大图表', 'zoomIn', () => this.zoom(1)))
      footer.append(this.controls)
    }
    viewport.addEventListener('wheel', e => {
      if (!this.enabled || !(e.ctrlKey || e.metaKey) || !e.deltaY) return
      e.preventDefault()
      const rect = viewport.getBoundingClientRect()
      this.zoom(Math.sign(-e.deltaY), e.clientX - rect.left, e.clientY - rect.top)
    }, { passive: false })
    let pointer, dragged = false
    viewport.addEventListener('pointerdown', e => {
      dragged = false
      if (!this.enabled || e.button !== 0 || !e.isPrimary || e.pointerType === 'touch' ||
        e.target === viewport || e.target.closest('input,select,textarea')) return
      pointer = { id: e.pointerId, x: e.clientX, y: e.clientY, left: viewport.scrollLeft, top: viewport.scrollTop }
    })
    window.addEventListener('pointermove', e => {
      if (pointer?.id !== e.pointerId || !(e.buttons & 1)) return
      const dx = e.clientX - pointer.x, dy = e.clientY - pointer.y
      if (!dragged && Math.hypot(dx, dy) < 5) return
      if (!dragged) {
        dragged = true
        viewport.setPointerCapture(e.pointerId)
        viewport.classList.add('panning')
      }
      viewport.scrollTo(pointer.left - dx, pointer.top - dy)
    })
    const finish = () => {
      pointer = undefined
      viewport.classList.remove('panning')
    }
    for (const name of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(name, finish)
    viewport.addEventListener('click', event => {
      if (dragged && event.detail) {
        event.stopPropagation()
        event.preventDefault()
      }
    }, true)
  }

  apply() {
    this.enabled = !filter && !['testing', 'overview'].includes(mode) && nodes.size > 0
    if (this.controls) this.controls.hidden = !this.enabled
    this.scale = this.enabled ? this.scales.get(mode) || 1 : 1
    body.style.zoom = String(this.scale)
    body.style.minWidth = this.scale > 1 ? viewport.clientWidth + 'px' : ''
    viewport.classList.toggle('can-pan', this.enabled)
    workflow.scale = this.scale
    const level = document.querySelector('.zoom-level')
    if (level) level.textContent = Math.round(this.scale * 100) + '%'
  }

  zoom(delta, x = viewport.clientWidth / 2, y = viewport.clientHeight / 2) {
    if (!this.enabled) return
    const old = this.scale
    const value = delta ? Math.min(20, Math.max(5, Math.round(old * 10) + delta)) / 10 : 1
    this.scales.set(mode, value)
    const left = (viewport.scrollLeft + x) * value / old - x
    const top = (viewport.scrollTop + y) * value / old - y
    this.apply()
    viewport.scrollTo(left, top)
    drawLinks()
    workflow.schedule()
    structure.schedule()
  }
}

class StructureView {
  sequence = 0
  summary = ''
  folds = new Set()
  constructor() {
    new ResizeObserver(() => this.schedule()).observe(body)
  }

  invalidate() {
    this.sequence++
    this.key = this.pending = this.data = undefined
  }

  receive(message) {
    if (!this.pending || message.sequence !== this.pending || mode !== message.type) return
    this.pending = undefined
    this.ticket = message.ticket
    this.data = message.data || null
    if (!filter) {
      render()
      if (mode === 'data' && !pinned) this.active?.scrollIntoView({ block: 'nearest' })
    }
  }

  render(focus) {
    const owner = ownerOf(focus, ['function', 'class', 'module'])
    if (!owner) return
    const key = mode === 'overview' ? mode : mode + owner.id
    if (this.key !== key) {
      this.invalidate()
      this.key = key
      this.folds.clear()
      this.pending = ++this.sequence
      vscode.postMessage({ type: mode, id: owner.id, sequence: this.pending })
    }
    if (this.pending) {
      this.summary = '正在分析…'
      return
    }
    if (!this.data) {
      this.summary = '暂时无法分析，请检查代码或切换目标。'
      body.append(el('div', 'hint', this.summary))
      return
    }
    if (mode === 'overview') this.overview(this.data)
    else this.flow(owner, this.data)
  }

  overview(info) {
    this.summary = '本地静态分析 · 仅概括已索引的文件'
    body.classList.add('overview')
    body.append(el('p', 'overview-description', info.description))
    if (info.path.length > 1) {
      body.append(el('h3', '', '一条调用路径'))
      const chain = el('div', 'overview-path')
      for (const node of info.path) {
        if (chain.childNodes.length) chain.append(icon('right'))
        chain.append(this.link(node))
      }
      body.append(chain)
    }
    body.append(el('h3', '', '主要模块'))
    for (const file of info.modules) {
      const section = el('section')
      section.append(this.link(file, 'module'), el('p', '', file.text))
      body.append(section)
    }
  }

  link(target, image) {
    const jump = button('跳转到 ' + target.name, image, () =>
      vscode.postMessage({ type: 'jump', id: target.id }), 'text-link')
    jump.append(el('span', '', target.name))
    return jump
  }

  flow(owner, info) {
    body.classList.add('data-flow')
    const head = el('div', 'wf-tools')
    const title = this.link(owner, owner.kind)
    title.classList.add('wf-title')
    const pin = button(pinned ? '取消固定，跟随编辑器' : '固定这个数据流', 'pin', () => {
      pinned = pinned ? undefined : owner.id
      render(true)
    })
    pin.setAttribute('aria-pressed', String(!!pinned))
    head.append(title, pin)
    body.append(head)
    if (info.incomplete) body.append(el('div', 'wf-note', '文件语法不完整，部分数据来源可能缺失。'))
    if (!info.steps.length) body.append(el('div', 'hint', '当前范围没有可追踪的数据。可搜索函数或移动编辑器光标。'))
    const graph = el('div', 'data-chart')
    this.summary = '静态数据流 · ' + info.steps.length + ' 个节点'
    this.items = []
    for (const [index, step] of info.steps.entries()) {
      const box = el('div', 'datum')
      box.dataset.kind = step.kind
      const row = el('div', 'datum-row')
      const jump = button('第 ' + step.line + ' 行，' + step.label + '，' + step.code, null,
        () => vscode.postMessage({ type: 'dataStep', ticket: this.ticket, index }), 'wf-jump')
      const label = el('div', 'wf-label')
      label.append(icon({ source: 'parameter', process: 'step', sink: 'result' }[step.kind]),
        el('span', '', step.label), el('span', 'spacer'), el('span', 'wf-line', String(step.line)))
      jump.append(label)
      const open = !this.folds.has(index)
      if (open) jump.append(el('code', 'wf-code', step.code))
      const toggle = button((open ? '收起' : '展开') + '第 ' + step.line + ' 行的表达式', open ? 'down' : 'right', () => {
        if (open) this.folds.add(index)
        else this.folds.delete(index)
        render()
        this.items[index]?.querySelector('.toggle')?.focus({ preventScroll: true })
      }, 'toggle')
      toggle.setAttribute('aria-expanded', String(open))
      row.append(jump, toggle)
      box.append(row)
      const dest = nodes.get(step.target)
      if (open && dest) {
        const target = this.link(dest, 'go')
        target.title = describe(dest)
        box.append(target)
      }
      if (open && (step.inputs.length > 1 || (step.inputs.length === 1 && step.inputs[0] !== index - 1))) {
        const inputs = el('div', 'data-inputs')
        for (const i of step.inputs) {
          const from = info.steps[i]
          const trace = button('定位到来源 ' + from.code, null, () => {
            const source = this.items[i]
            source.scrollIntoView({ block: 'nearest' })
            source.querySelector('.wf-jump').focus({ preventScroll: true })
          }, 'text-link')
          trace.textContent = '← ' + from.line + ' 行'
          inputs.append(trace)
        }
        box.append(inputs)
      }
      this.items.push(box)
      graph.append(box)
    }
    body.append(graph)
    if (info.truncated) body.append(el('div', 'wf-note', '内容过长，已截取部分数据流。'))
    this.schedule()
  }

  highlight(scroll) {
    const c = workflow.cursor
    if (mode !== 'data' || !this.data?.steps || !c) return
    const steps = this.data.steps
    let selected = -1
    for (const [i, s] of steps.entries()) {
      if (s.uri !== c.uri || s.from > c.offset || c.offset > s.to) continue
      const old = steps[selected]
      if (!old || old.to - old.from > s.to - s.from) selected = i
    }
    if (selected < 0) selected = steps.findIndex(s => s.uri === c.uri && s.line === c.line)
    const active = this.items[selected]
    if (this.active === active) return
    this.active?.removeAttribute('aria-current')
    this.active = active
    active?.setAttribute('aria-current', 'step')
    if (scroll && !pinned) active?.scrollIntoView({ block: 'nearest' })
  }

  schedule() {
    if (mode !== 'data' || this.frame) return
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined
      const chart = body.querySelector('.data-chart')
      if (!chart || mode !== 'data') return
      chart.querySelector('.data-lines')?.remove()
      const lines = svg('svg', { class: 'data-lines', width: chart.offsetWidth, height: chart.offsetHeight, 'aria-hidden': 'true' })
      const boxes = this.items.map(n => ({ x: n.offsetLeft, y: n.offsetTop, w: n.offsetWidth, h: n.offsetHeight }))
      const lanes = []
      for (const [i, step] of this.data.steps.entries()) {
        for (const from of step.inputs) {
          const a = boxes[from], b = boxes[i]
          let d
          if (from + 1 === i) {
            const x = b.x + b.w / 2
            d = 'M' + x + ' ' + (a.y + a.h) + ' V' + (b.y - 2) + ' m-3 -4 l3 4 3-4'
          } else {
            let lane = lanes.findIndex(end => end <= from)
            if (lane < 0) lane = lanes.length
            lanes[lane] = i
            const x = a.x - 8 - 5 * (lane % 5)
            d = 'M' + a.x + ' ' + (a.y + a.h / 2 + 5) + ' H' + x + ' V' + (b.y + b.h / 2 - 5) +
              ' H' + (b.x - 2) + ' m-4 -3 l4 3 -4 3'
          }
          lines.append(svg('path', { d }))
        }
      }
      chart.append(lines)
    })
  }
}
