'use strict'

class TestingView {
  stale = true
  summary = '选择要测试的函数'
  selected = -1
  group = 'all'
  expanded = false
  menu = false

  testable(n) {
    return !!n?.testable
  }

  name(n) {
    const owner = nodes.get(n.parent)
    return owner?.kind === 'class' ? owner.name + '.' + n.name : n.name
  }

  select(id) {
    pinned = id
    clearSearch()
    this.stale = true
    render(true)
  }

  placeDetail() {
    const layout = body.querySelector('.tc-layout')
    if (!layout) return
    const detail = layout.querySelector('.tc-detail')
    const wide = layout.clientWidth >= 650
    const empty = layout.querySelector('.tc-empty')
    if (wide && !detail && !empty) layout.append(el('div', 'tc-empty', '点选用例查看输入、预期与执行过程。'))
    if (!wide) empty?.remove()
    if (detail) {
      const holder = wide ? layout : layout.querySelector('.tc-case-button[aria-expanded=true]')?.parentElement
      if (holder && detail.parentElement !== holder) holder.append(detail)
    }
  }

  remember() {
    const fields = [...body.querySelectorAll('.tc-form textarea')]
    const active = fields.indexOf(document.activeElement)
    const field = fields[active]
    return {
      list: body.querySelector('.tc-list')?.scrollTop,
      detail: body.querySelector('.tc-detail')?.scrollTop,
      selected: body.querySelector('.tc-case-button[aria-expanded=true]')?.dataset.case,
      field: active, from: field?.selectionStart, to: field?.selectionEnd, scroll: field?.scrollTop
    }
  }

  restore(state) {
    const list = body.querySelector('.tc-list')
    if (list && state.list) list.scrollTop = state.list
    const detail = body.querySelector('.tc-detail')
    if (detail && state.detail && state.selected === String(this.selected)) detail.scrollTop = state.detail
    const field = body.querySelectorAll('.tc-form textarea')[state.field]
    if (field) {
      field.focus({ preventScroll: true })
      field.setSelectionRange(state.from, state.to)
      field.scrollTop = state.scroll
    }
  }

  send(action, extra = {}) {
    if (!this.id) return
    if (action !== 'open' && mode === 'testing') {
      pinned = this.id
      save()
    }
    vscode.postMessage({ type: 'testing', action, id: this.id, revision: this.data?.revision, ...extra })
  }

  receive(msg) {
    if (msg.id !== this.id) return
    const previouslyRunning = this.data?.job
    const oldRevision = this.data?.revision
    const previousSamples = this.data?.samples
    if (msg.data) this.data = msg.data
    const observed = workflow.observed
    if (mode === 'workflow' && observed?.id === msg.id && msg.data &&
      (msg.data.job || msg.data.revision !== oldRevision ||
        JSON.stringify(msg.data.results[observed.index]) !== JSON.stringify(observed.report))) {
      workflow.observed = undefined
      if (!filter) render()
    }
    this.error = msg.error
    if (msg.prompt) {
      this.importing = { prompt: msg.prompt, text: '' }
      this.editor = undefined
      this.menu = false
    }
    if (!msg.error && this.data && oldRevision !== this.data.revision) {
      if (this.pendingSave) {
        const firstNew = this.data.samples.findIndex((s, i) => !previousSamples?.[i] || (s.proposal && !previousSamples[i].proposal))
        this.selected = this.editor?.index ?? firstNew
        this.editor = undefined
        this.importing = undefined
        this.pendingSave = false
        this.group = 'all'
      }
      this.confirmDelete = undefined
    }
    if (msg.error) this.pendingSave = false
    if (previouslyRunning && !this.data?.job) {
      const first = this.data?.results.findIndex(r => r && ['error', 'fail'].includes(r.status))
      if (first >= 0 && this.runAll) { this.selected = first; this.group = 'all' }
      this.runAll = false
    }
    if (mode === 'testing' && !filter) {
      render()
      if ((previouslyRunning && !this.data?.job || oldRevision !== this.data?.revision) && this.selected >= 0) {
        body.querySelector('[data-case="' + this.selected + '"]')?.scrollIntoView({ block: 'nearest' })
      }
    }
  }

  action(label, image, handler, cls = 'tc-button', disabled = false) {
    const b = button(label, image, handler, cls)
    b.append(el('span', '', label))
    b.disabled = disabled
    return b
  }

  render(focus) {
    body.classList.add('tc-view')
    const container = el('div', 'tc-wrap')
    body.append(container)
    const candidates = [...nodes.values()].filter(n => this.testable(n))
    let owner = nodes.get(focus)
    while (owner && !['module', 'class', 'function'].includes(owner.kind)) owner = nodes.get(owner.parent)
    const node = this.testable(owner) ? owner : candidates.find(n => n.parent === owner?.id) ||
      candidates.find(n => nodes.get(n.parent)?.parent === owner?.id)
    const head = el('div', 'tc-head')
    const select = el('select', 'tc-select')
    select.setAttribute('aria-label', '测试目标')
    const option = el('option', '', '选择函数或方法')
    option.value = ''
    option.disabled = true
    select.append(option)
    for (const n of candidates) {
      const opt = el('option', '', this.name(n) + '  ·  ' + n.file)
      opt.value = n.id
      select.append(opt)
    }
    select.value = node?.id || ''
    select.addEventListener('change', () => this.select(select.value))
    head.append(select)
    if (node) {
      head.append(button('跳转到测试目标', 'go', () => vscode.postMessage({ type: 'jump', id: node.id })))
      if (!panel) head.append(button('在编辑区展开测试', 'expand', () => this.send('expand')))
    }
    container.append(head)
    if (!node) {
      this.id = undefined
      this.summary = '等待选择函数'
      container.append(el('div', 'tc-tip', '请从上方选择模块级函数或类方法，或在 Python 函数内打开测试。'))
      return
    }
    if (this.id !== node.id) {
      this.id = node.id
      this.data = this.error = this.editor = this.importing = this.confirmDelete = undefined
      this.stale = true
      this.selected = -1
      this.menu = this.expanded = this.pendingSave = this.runAll = false
      this.group = 'all'
    }
    if (this.stale) {
      this.stale = false
      this.send('open')
    }
    if (this.error) container.append(el('div', 'tc-error', this.error))
    if (!this.data) {
      this.summary = '正在生成测试…'
      if (!this.error) container.append(el('div', 'hint', this.summary))
      return
    }
    const { target, samples, results, job, trusted, runnable, notice } = this.data
    const building = !!(this.editor || this.importing)
    this.busy = !!job
    this.blocked = this.busy || !trusted || !runnable
    const signature = el('code', 'tc-signature', target.signature)
    signature.title = target.signature
    container.append(signature)
    if (target.constructorSignature) container.append(el('div', 'tc-disclosure', '构造参数 · ' + target.constructorSignature))
    const actions = el('div', 'tc-actions')
    if (job) actions.append(this.action('停止', 'stop', () => this.send('stop'), 'tc-button tc-stop'))
    else actions.append(this.action('运行全部', 'start', () => {
      this.runAll = true
      this.send('run')
    }, 'tc-button primary', this.blocked || building || !samples.length))
    actions.append(this.action('AI 补边界', 'spark', () => { this.group = 'all'; this.send('ai') }, 'tc-button', this.busy || building || !trusted))
    const more = button('更多测试操作', 'more', () => { this.menu = !this.menu; render() })
    more.disabled = building
    more.setAttribute('aria-expanded', String(this.menu))
    actions.append(more)
    container.append(actions)
    if (this.menu) this.more(container)
    if (!trusted) container.append(el('div', 'tc-tip', '受限模式下可编辑用例。运行 Python 和请求 AI 需要信任工作区。'))
    else if (!runnable) container.append(el('div', 'tc-tip', '请先将函数保存到本地 Python 文件。'))
    else if (!job) container.append(el('div', 'tc-disclosure', '运行时会导入并执行已保存的项目代码。'))
    if (job) container.append(el('div', 'tc-progress', job.label + (job.index === undefined ? '' : ' · ' + (job.index + 1) + ' / ' + samples.length)))
    if (notice) container.append(el('div', 'tc-tip', notice))
    if (this.importing) this.importForm(container)
    if (this.editor) this.form(container)
    const counts = { all: samples.length, pass: 0, fail: 0, pending: 0 }
    for (let i = 0; i < samples.length; i++) {
      const s = results[i]?.status
      if (s === 'pass') counts.pass++
      else if (s === 'fail' || s === 'error') counts.fail++
      else counts.pending++
    }
    this.summary = counts.pass + ' 通过　' + counts.fail + ' 失败　' + counts.pending + ' 待测或待确认'
    const tabs = el('div', 'tc-tabs')
    for (const [key, label] of [['all', '全部'], ['pass', '通过'], ['fail', '失败'], ['pending', '待定']]) {
      const b = this.action(label + ' ' + counts[key], null, () => { this.group = key; this.selected = -1; render() }, 'tc-tab')
      b.dataset.kind = key
      b.setAttribute('aria-pressed', String(this.group === key))
      tabs.append(b)
    }
    container.append(tabs)
    const operations = el('div', 'tc-operations')
    operations.append(
      this.action('添加用例', 'zoomIn', () => this.edit(), 'tc-link', this.busy || building),
      el('span', 'spacer'),
      this.action('生成代码', 'fileCode', () => this.send('preview'), 'tc-link', !samples.length || !runnable),
      this.action('另存为', 'save', () => this.send('save'), 'tc-link', !samples.length || !runnable))
    container.append(operations)
    const layout = el('div', 'tc-layout'), list = el('div', 'tc-list')
    layout.append(list)
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i], report = results[i]
      const state = job?.index === i ? 'running' : report?.status || (sample.expected ? 'ready' : 'pending')
      const key = state === 'pass' ? 'pass' : ['fail', 'error'].includes(state) ? 'fail' : 'pending'
      if (this.group !== 'all' && this.group !== key) continue
      const selected = i === this.selected
      const item = el('div', 'tc-case')
      item.dataset.state = state
      const line = button((selected ? '收起' : '展开') + '用例 ' + sample.name, null, () => {
        this.selected = selected ? -1 : i
        this.confirmDelete = undefined
        this.expanded = false
        render()
        body.querySelector('[data-case="' + i + '"]')?.focus({ preventScroll: true })
      }, 'tc-case-button')
      line.dataset.case = i
      line.setAttribute('aria-expanded', String(selected))
      line.append(icon(selected ? 'down' : 'right'), icon(({ pass: 'end', fail: 'failed', error: 'stop', observed: 'pending', running: 'wait' })[state] || 'pending'))
      const content = el('span', 'tc-case-text')
      content.append(el('span', 'tc-case-name', sample.name))
      const title = JSON.stringify(sample.args) + (sample.kwargs ? ' ' + JSON.stringify(sample.kwargs) : '')
      const sub = el('code', 'tc-case-input', title)
      sub.title = title
      content.append(sub)
      const status = sample.proposal && ['pending', 'observed'].includes(state) ? '有建议' :
        ({ pass: '通过', fail: '失败', error: '错误', observed: '待确认', ready: '待运行', pending: '缺预期', running: '运行中' })[state]
      line.append(content, el('span', 'tc-state', status))
      item.append(line)
      if (selected) item.append(this.detail(i, sample, report))
      list.append(item)
    }
    if (!list.childElementCount) list.append(el('div', 'tc-tip', samples.length ? '这个分组没有用例。' : '请添加用例，或在更多操作中生成本地用例。'))
    container.append(layout)
    this.placeDetail()
  }

  more(container) {
    const menu = el('div', 'tc-menu')
    for (const [action, label] of [['generate', '补齐本地用例'], ['more', '增加本地边界'], ['reference', '使用参考函数填预期'], ['prompt', '查看 AI 提示词并导入']]) {
      menu.append(this.action(label, null, () => { this.menu = false; this.send(action); render() }, 'tc-link', this.busy || action === 'reference' && this.blocked))
    }
    container.append(menu)
  }

  field(container, label, value, change, lines = 1) {
    const wrap = el('label', 'tc-field')
    wrap.append(el('span', '', label))
    const input = el('textarea')
    input.rows = lines
    input.spellcheck = false
    input.value = value
    input.addEventListener('input', () => change(input.value))
    wrap.append(input)
    container.append(wrap)
    return input
  }

  importForm(container) {
    const state = this.importing
    const area = el('div', 'tc-form')
    const guide = el('details')
    guide.append(el('summary', '', '查看提示词'))
    const prompt = this.field(guide, '复制后可交给你选择的 AI', state.prompt, () => { }, 7)
    prompt.readOnly = true
    prompt.addEventListener('focus', () => prompt.select())
    area.append(guide)
    this.field(area, '粘贴 JSON 数组', state.text, v => state.text = v, 5).placeholder = '[{"name":"零值","args":[0],"expected":{"value":0}}]'
    const actions = el('div', 'tc-actions')
    actions.append(this.action('导入用例', null, () => { this.pendingSave = true; this.send('import', { content: state.text }) }, 'tc-button primary'),
      this.action('取消', null, () => { this.importing = undefined; this.pendingSave = false; render() }))
    area.append(actions)
    container.append(area)
  }

  edit(index) {
    pinned = this.id
    this.menu = false
    const sample = this.data.samples[index]
    const value = sample?.expected || sample?.proposal
    const input = sample ? { args: sample.args, kwargs: sample.kwargs, initArgs: sample.initArgs, initKwargs: sample.initKwargs } :
      this.data.target.instance ? { args: [], initArgs: [] } : { args: [] }
    this.editor = {
      index, revision: this.data.revision, name: sample?.name || '自定义用例', input: JSON.stringify(input, null, 2),
      kind: value ? ('value' in value ? 'value' : 'raises') : 'unknown',
      answer: value ? ('value' in value ? JSON.stringify(value.value) : value.raises) : ''
    }
    this.importing = undefined
    this.error = undefined
    this.pendingSave = false
    render()
    body.querySelector('.tc-form')?.scrollIntoView({ block: 'nearest' })
  }

  form(container) {
    const state = this.editor
    const area = el('div', 'tc-form')
    this.field(area, '用例名称', state.name, v => state.name = v)
    this.field(area, '输入参数 · JSON', state.input, v => state.input = v, 5)
    area.append(el('div', 'tc-disclosure', 'args 为位置参数，kwargs 为关键字参数。' + (this.data.target.instance ? '构造函数使用 initArgs 和 initKwargs。' : '')))
    const type = el('select', 'tc-select')
    type.setAttribute('aria-label', '预期类型')
    for (const [k, label] of [['unknown', '暂不填预期'], ['value', '预期返回值 · JSON'], ['raises', '预期抛出异常']]) {
      const opt = el('option', '', label)
      opt.value = k
      type.append(opt)
    }
    type.value = state.kind
    type.addEventListener('change', () => { state.kind = type.value; render() })
    area.append(type)
    if (state.kind !== 'unknown') this.field(area, state.kind === 'raises' ? '异常类型，如 ValueError' : '正确结果，字符串请加双引号',
      state.answer, v => state.answer = v, 2)
    const actions = el('div', 'tc-actions')
    actions.append(this.action('保存用例', null, () => {
      try {
        const input = JSON.parse(state.input)
        if (!input || Array.isArray(input) || typeof input !== 'object') throw Error('输入必须是含 args 的对象。')
        const expected = state.kind === 'unknown' ? undefined : state.kind === 'raises' ? { raises: state.answer.trim() } : { value: JSON.parse(state.answer) }
        this.pendingSave = true
        this.send('edit', { index: state.index, revision: state.revision, item: { ...input, name: state.name, expected } })
      } catch (e) {
        this.error = '请检查 JSON 格式。' + e.message
        render()
      }
    }, 'tc-button primary', this.busy), this.action('取消', null, () => { this.editor = undefined; this.error = undefined; this.pendingSave = false; render() }))
    area.append(actions)
    container.append(area)
  }

  value(label, value, cls = '') {
    const box = el('div', 'tc-value ' + cls)
    box.append(el('div', 'tc-caption', label), el('pre', '', typeof value === 'string' ? value : JSON.stringify(value, null, 2)))
    return box
  }

  display(check) {
    if (!check) return '尚未填写'
    return 'raises' in check ? '抛出 ' + check.raises : JSON.stringify(check.value, null, 2)
  }

  detail(index, sample, report) {
    const pane = el('section', 'tc-detail')
    pane.setAttribute('aria-label', '用例详情')
    const tools = el('div', 'tc-operations')
    const disabled = this.busy || !!this.editor || !!this.importing
    tools.append(this.action('单独运行', 'start', () => this.send('run', { index }), 'tc-link', this.blocked || disabled),
      this.action('编辑', 'edit', () => this.edit(index), 'tc-link', disabled),
      this.action(this.confirmDelete === index ? '确认删除' : '删除', 'trash', () => {
        if (this.confirmDelete === index) {
          this.selected = -1
          this.send('delete', { index })
        } else { this.confirmDelete = index; render() }
      }, 'tc-link', disabled))
    pane.append(tools)
    const input = { args: sample.args, kwargs: sample.kwargs, initArgs: sample.initArgs, initKwargs: sample.initKwargs }
    pane.append(this.value('输入 · ' + sample.origin, JSON.stringify(input)))
    const pair = el('div', 'tc-compare')
    const different = report?.status === 'fail'
    pair.append(this.value('预期' + (sample.source ? ' · ' + sample.source : ''), this.display(sample.expected), different ? 'good' : ''),
      this.value('实际', report?.actual ? this.display(report.actual) : report?.problem || '尚未运行', different ? 'bad' : ''))
    pane.append(pair)
    if (!sample.expected) {
      if (sample.proposal) {
        pane.append(this.value((sample.proposalSource || sample.origin) + ' 建议预期 · 未确认', this.display(sample.proposal)))
        const choices = el('div', 'tc-operations')
        choices.append(this.action('确认建议预期', null, () => this.send('proposal', { index }), 'tc-link', disabled),
          this.action('忽略建议', null, () => this.send('dismiss', { index }), 'tc-link', disabled))
        pane.append(choices)
      }
      if (report?.actual) pane.append(this.action('确认实际值为回归基准', null, () => this.send('actual', { index }), 'tc-link', disabled))
      if (!sample.proposal) pane.append(this.action('填写正确结果', null, () => this.edit(index), 'tc-link', disabled))
    }
    if (!report) return pane
    if (report.message) pane.append(el('div', report.status === 'pass' ? 'tc-disclosure' : 'tc-error', report.message))
    if (report.differences?.length) {
      const diff = el('div', 'tc-diffs')
      diff.append(el('div', 'tc-caption', '具体差异 · ' + report.differences.length + (report.differences.length >= 32 ? '（仅显示前 32 项）' : '')))
      for (const d of report.differences) {
        const change = el('div', 'tc-diff')
        change.append(el('code', 'tc-path', d.path), el('span', 'tc-reason', d.reason))
        if (d.path !== '$') change.append(el('pre', 'good', '预期  ' + (JSON.stringify(d.expected) ?? '不存在')),
          el('pre', 'bad', '实际  ' + (JSON.stringify(d.actual) ?? '不存在')))
        diff.append(change)
      }
      pane.append(diff)
    }
    if (report.frames?.length) {
      pane.append(el('div', 'tc-caption', '异常调用栈'))
      report.frames.forEach((frame, i) => {
        const title = frame.file + ':' + frame.line + ' · ' + frame.name
        const jump = frame.uri ? this.action(title, 'go', () => this.send('line', { index, frame: i }), 'tc-link tc-source') : el('span', 'tc-caption', title)
        pane.append(jump, el('pre', 'tc-frame', frame.code))
      })
    }
    if (report.trace?.length) {
      const toggle = this.action('执行路径 · ' + (report.truncated ? '最近 ' : '') + report.trace.length + ' 步', this.expanded ? 'down' : 'right',
        () => { this.expanded = !this.expanded; render() }, 'tc-link tc-trace')
      toggle.setAttribute('aria-expanded', String(this.expanded))
      pane.append(toggle)
      pane.append(this.action('在流程图中查看执行路径', 'workflow', () => {
        workflow.observed = { id: this.id, index, name: sample.name, report, top: viewport.scrollTop }
        switchMode('workflow', this.id)
      }, 'tc-link tc-show-flow', disabled))
      if (this.expanded) {
        for (const [step, line] of report.trace.entries()) {
          const source = this.data.trace[line] || ''
          const go = button('跳到第 ' + line + ' 行 ' + source, null, () => this.send('line', { index, line }), 'tc-source-step')
          const text = el('code', '', source)
          if (report.changes?.[step]) text.append(el('span', 'tc-changes', report.changes[step].join('　')))
          go.append(el('span', 'tc-line', String(line)), text)
          pane.append(go)
        }
      } else {
        const line = report.returned && report.trace.includes(report.returned) ? report.returned : report.trace.at(-1)
        pane.append(this.action((report.returned && !report.actual?.raises ? '返回位置' : '最后执行') + ' · 第 ' + line + ' 行', 'go',
          () => this.send('line', { index, line }), 'tc-link tc-source'))
      }
    }
    for (const [type, text] of [['标准输出', report.stdout], ['标准错误', report.stderr]]) if (text) pane.append(this.value(type, text))
    return pane
  }
}
