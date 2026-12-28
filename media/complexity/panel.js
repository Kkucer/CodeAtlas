'use strict'

// The report is deliberately separate from the architecture and test webviews.
const vscode = acquireVsCodeApi()
const root = document.getElementById('analysis')
const icons = {
  time: 'M6 1h4 M8 1v2 M12 4l1.5-1.5 M8 3a5.8 5.8 0 1 0 0 11.6A5.8 5.8 0 0 0 8 3 M8 5v4l2 1',
  space: 'M1 5l7-3 7 3-7 3z M1 8l7 3 7-3 M1 11l7 3 7-3',
  switch: 'M1.5 5h12l-3-3 M14.5 11h-12l3 3',
  pin: 'M7 2h7v7l-2-2-4 4v3l-6-6h3l4-4z M5 11l-4 4',
  open: 'M3 13L13 3 M5 3h8v8',
  down: 'M4 6l4 4 4-4',
  symbol: 'M2 5l6-3.5L14 5 8 8.5z M2 5v6l6 3.5 6-3.5V5 M8 8.5v6 M5 3.25l6 3.5v3'
}
const labels = { time: '时间', space: '空间' }
let ticket = 0, request = 0, selected, summary
let pin, dimensions, detail, controls = {}

function element(tag, name, text) {
  const node = document.createElement(tag)
  if (name) node.className = name
  if (text !== undefined) node.textContent = text
  return node
}
function icon(name) {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns,'svg')
  svg.setAttribute('viewBox','0 0 16 16')
  svg.setAttribute('aria-hidden','true')
  const path = document.createElementNS(ns,'path')
  path.setAttribute('d',icons[name])
  svg.append(path)
  return svg
}
function button(name, label, handler) {
  const b = element('button',name)
  b.type = 'button'
  b.title = label
  b.setAttribute('aria-label',label)
  b.addEventListener('click',handler)
  return b
}
function updatePin(pinned) {
  if (!pin) return
  pin.setAttribute('aria-pressed', String(pinned))
  pin.title = pinned ? '取消固定，跟随编辑器' : '固定当前函数'
  pin.setAttribute('aria-label',pin.title)
}
function setDimensions(items) {
  dimensions.replaceChildren()
  for (const {symbol,meaning} of items) {
    const item = element('span','scale')
    item.append(element('code','letter',symbol),element('span','equals','='),element('code','',meaning))
    dimensions.append(item)
  }
  dimensions.hidden = !items.length
}
function updateControls() {
  for (const [metric,b] of Object.entries(controls)) {
    const open = metric === selected
    const text = (open?'收起':'解释')+labels[metric]
    b.replaceChildren(element('span','',text),icon('down'))
    b.title = text+'复杂度'
    b.setAttribute('aria-label',text)
    b.setAttribute('aria-expanded',String(open))
  }
}
function explain(metric) {
  selected = selected===metric ? undefined : metric
  request++
  updateControls()
  setDimensions(summary.dimensions)
  detail.hidden = !selected
  detail.replaceChildren()
  if (selected) detail.append(element('p','muted','正在整理推导…'))
  vscode.postMessage({type:'explain',ticket,request,metric:selected||'hide'})
}
function measurement(metric, label) {
  const value = summary[metric]
  const row = element('section','measure '+metric)
  row.dataset.metric = metric
  const name = element('h2','metric')
  name.append(icon(metric),element('span','',label))
  const order = element('code','order',value)
  if (!value.startsWith('O(')) order.classList.add('uncertain')
  const toggle = button('explain','解释'+labels[metric],()=>explain(metric))
  toggle.setAttribute('aria-controls','derivation')
  controls[metric] = toggle
  row.append(name,order,toggle)
  return row
}
function render(msg) {
  ticket = msg.ticket
  summary = msg.summary
  selected = undefined
  controls = {}
  request = 0
  root.replaceChildren()
  const tools = element('header')
  const choose = button('choose','切换函数',()=>vscode.postMessage({type:'choose'}))
  choose.append(icon('switch'),element('span','','切换函数'))
  pin = button('pin','固定当前函数',()=>vscode.postMessage({type:'pin'}))
  pin.append(icon('pin'))
  updatePin(msg.pinned)
  tools.append(element('span','context','复杂度分析'),choose,pin)
  root.append(tools)
  if (!summary) {
    root.append(element('p','muted','当前函数已不可用。请切换函数，或回到 Python 编辑器。'))
    return
  }
  const heading = element('div','target')
  const title = element('h1')
  title.append(icon('symbol'),element('code','',summary.name+'()'))
  const source = button('definition','跳转到函数定义',()=>vscode.postMessage({type:'definition',ticket}))
  source.append(element('span','',summary.file+':'+summary.line),icon('open'))
  heading.append(title,source)
  dimensions = element('div','dimensions')
  setDimensions(summary.dimensions)
  const results = element('div','estimates')
  results.append(measurement('time','时间复杂度'),measurement('space','峰值额外空间'))
  updateControls()
  detail = element('section','detail')
  detail.id = 'derivation'
  detail.setAttribute('aria-live','polite')
  detail.hidden = true
  root.append(heading,dimensions,results,element('p','scope','静态估算，额外空间含新建的返回值。'),detail)
  window.scrollTo(0,0)
}

function showDetail(msg) {
  if (msg.ticket!==ticket || msg.request!==request || msg.metric!==selected || !selected) return
  setDimensions(msg.dimensions)
  detail.replaceChildren()
  const heading = element('h2','detail-title',labels[selected]+'复杂度怎么算')
  const list = element('ol','steps')
  for (const item of msg.steps) {
    const step = element('li','step')
    const heading = element('h3','',item.title)
    const jump = button('source','跳转到 '+item.file+' 第 '+item.line+' 行',()=>
      vscode.postMessage({type:'source',ticket,request,index:item.index}))
    const line = (item.file!==summary.file?item.file+' ':'')+'L'+item.line
    jump.append(element('span','line',line),element('code','snippet',item.code),icon('open'))
    step.append(heading,jump,element('p','reason',item.reason))
    if (item.equation) step.append(element('code','formula',item.equation))
    list.append(step)
  }
  detail.append(heading,list)
  if (msg.truncated) detail.append(element('p','muted','推导较长，仅展示前 32 个步骤。'))
  detail.append(element('p','conclusion',msg.conclusion))
  if (heading.getBoundingClientRect().bottom>window.innerHeight-40) heading.scrollIntoView({block:'start'})
}

window.addEventListener('message',({data:msg})=>{
  if (msg?.type==='summary' && msg.ticket>=ticket) render(msg)
  else if (msg?.type==='detail') showDetail(msg)
  else if (msg?.type==='pinned') updatePin(msg.pinned)
})
document.addEventListener('keydown',event=>{
  if (event.key==='Escape' && selected) {
    const button=controls[selected]
    explain(selected)
    button.focus()
  }
})
vscode.postMessage({type:'ready'})
