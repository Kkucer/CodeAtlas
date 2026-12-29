import { chromium, type Page } from 'playwright-core'
import { readFileSync, mkdirSync } from 'node:fs'
import assert from 'node:assert/strict'
import { parse } from '../src/parse'
import { Project } from '../src/project'
import { WorkflowBuilder } from '../src/workflow'

const files = ['orders.py', 'pricing.py', 'main.py'].map(path => parse({
  path, uri:path, root: 'shop', text: readFileSync('examples/shop/' + path, 'utf8')
}))
let project = new Project(files)
let ticket = 0
const errors: string[] = []
const id = 'orders.py/Order/quote'
const classId = 'orders.py/Order'
const cursor = { uri:'orders.py', offset: files[0].text.indexOf('amount = self.cart.'), line: 17 }

async function load(page: Page, panel = false) {
  page.setDefaultTimeout(4000)
  page.on('pageerror', e => errors.push(e.message))
  await page.exposeFunction('getWorkflow', (id: string) => {
    return {type: 'workflow', data: new WorkflowBuilder(project).build(id), ticket: ++ticket}
  })
  await page.setContent(`<body data-panel="${panel}"><main id="app"></main><script>
    const messages = []
    function acquireVsCodeApi() {
      return {postMessage: msg => {
        messages.push(msg)
        if (msg.type === 'workflow') getWorkflow(msg.id).then(r => window.postMessage({...r, sequence: msg.sequence}, '*'))
      }, getState: () => ({}), setState: state => {}}
    }
  </script></body>`)
  for (const file of ['graph', 'workflow', 'testing', 'structure']) await page.addStyleTag({path: 'media/' + file + '.css'})
  for (const file of ['workflow', 'testing', 'structure', 'graph']) await page.addScriptTag({path: 'media/' + file + '.js'})
  await page.evaluate(msg => window.postMessage(msg, '*'), {
    type: 'update', graph: project.graph(), current: id, cursor, status: '', workflow: panel, focus: panel ? id : undefined
  })
}
async function shot(page:Page, name:string) {
  await page.locator('.wf-wires path').first().waitFor({state:'attached'})
  await page.evaluate(() => new Promise(r => requestAnimationFrame(()=>requestAnimationFrame(r))))
  await page.screenshot({path: '.test-output/' + name + '.png'})
}
async function test() {
  mkdirSync('.test-output', {recursive:true})
  const browser = await chromium.launch({channel:'chrome',headless:true})
  try {
    const page = await browser.newPage({viewport:{width: 326, height: 900}, deviceScaleFactor: 1})
    await load(page)
    await page.getByText('流程', {exact:true}).click()
    await page.locator('.wf-step').first().waitFor()
    await shot(page,'workflow')
    assert.equal(await page.locator('.wf-step').count(), 6)
    assert.equal(await page.locator('.wf-step[aria-current=step] .wf-line').innerText(), '17')
    await page.locator('.wf-step[data-kind=raise] .wf-jump').click()
    assert.deepEqual(await page.evaluate('messages.at(-1)'), {type:'step', ticket, index:1})
    await page.evaluate(() => window.postMessage({type:'update',current:'orders.py/Order/quote',status:'',
      cursor:{uri:'orders.py',line:16, offset:0}}, '*'))
    await page.locator('.wf-step[data-kind=raise][aria-current=step]').waitFor()
    await page.getByRole('button', {name:'折叠分支 成立'}).first().click()
    assert.equal(await page.locator('.wf-step[data-kind=raise]').count(), 0)
    await page.getByRole('button', {name:'展开分支 成立'}).click()
    const changedFile = parse({...files[0],text:files[0].text.replace('quantity >= 10','quantity >= 20')})
    project = new Project([changedFile, ...files.slice(1)])
    await page.evaluate(msg => window.postMessage(msg,'*'),{type:'update',current:id,cursor,graph:project.graph(),status:''})
    await page.getByText('quantity >= 20', {exact:true}).waitFor()
    assert.equal(await page.getByText('quantity >= 10', {exact:true}).count(),0)
    await page.getByRole('button', {name:'查看 Cart.checkout 的流程'}).click()
    await page.getByText('Cart.checkout', {exact:true}).first().waitFor()
    await page.getByRole('button', {name:'返回 quote'}).click()
    await page.getByRole('button', {name:'查看 Order 的完整流程'}).click()
    await page.getByRole('button', {name:'展开 pay()'}).waitFor()
    await page.mouse.move(3,1)
    await shot(page,'workflow-class')
    await page.getByRole('button', {name:'展开 pay()'}).click()
    await page.getByRole('button', {name:'单独查看 pay()'}).click()
    await page.getByText('Order.pay', {exact:true}).waitFor()
    await page.getByRole('button', {name:'在编辑区展开流程图'}).click()
    assert.deepEqual(await page.evaluate('messages.at(-1)'), {type:'expand', id: classId+'/pay'})
    await page.getByRole('button', {name:'搜索符号或文件'}).click()
    await page.locator('input').fill('batch')
    await page.getByRole('button', {name:'查看 batch_total 的工作流程', exact:true}).click()
    await page.locator('.wf-step[data-kind=loop]').waitFor()
    await page.setViewportSize({width:220,height:880})
    await shot(page,'workflow-loop')
    assert.equal(await page.locator('.viewport').evaluate(e=>e.scrollWidth<=e.clientWidth),true)
    await page.getByRole('button', {name:'跟随编辑器',exact:true}).click()
    await page.getByText('Order.quote', {exact:true}).waitFor()
    await page.getByText('整体', {exact:true}).click()
    await page.locator('.row[data-id="orders.py/Order"] .jump').hover()
    await page.getByRole('button', {name:'查看 Order 的工作流程',exact:true}).click()
    await page.getByRole('button',{name:'展开 pay()'}).or(page.getByRole('button',{name:'折叠 pay()'})).waitFor()
    project = new Project(files)
    const wide = await browser.newPage({viewport:{width: 910,height:1030},deviceScaleFactor:1})
    await load(wide, true)
    await wide.locator('.wf-step').first().waitFor()
    await shot(wide,'workflow-panel')
    await wide.getByRole('button',{name:'缩小流程图'}).click()
    assert.equal(await wide.locator('.zoom-level').innerText(), '90%')
    await wide.getByRole('button',{name:'恢复原始比例'}).click()
    await wide.addStyleTag({content:`:root {--vscode-editor-background:#fff;--vscode-editor-foreground:#343434;
      --vscode-sideBar-background:#f3f3f3;--vscode-sideBar-foreground:#343434;--vscode-descriptionForeground:#555;
      --vscode-focusBorder:#0078d4;--vscode-textLink-foreground:#005fb8;--vscode-errorForeground:#b42318;
      --vscode-symbolIcon-functionForeground:#652d90;--vscode-symbolIcon-classForeground:#a05a00;
      --vscode-tree-indentGuidesStroke:#bababa}`})
    await wide.evaluate(() => {
      document.body.classList.add('vscode-light')
      window.postMessage({type:'update', current:'orders.py/batch_total', workflow:true, focus:'orders.py/batch_total'},'*')
    })
    await wide.locator('.wf-step[data-kind=loop]').waitFor()
    await shot(wide,'workflow-panel-loop')
    assert.equal(await wide.locator('.wf-wires .repeat').count(),2)
    assert.equal(await wide.locator('.wf-wires .escape').count(),1)
    assert.equal(await wide.getByRole('button',{name:'查看 Order.pay 的流程'}).count(),1)
    const header = wide.getByRole('button',{name:'跳转到第 39 行，except ValueError'})
    await header.click()
    assert.equal(await wide.evaluate('messages.at(-1).type'),'step')
    const ticketBefore = ticket
    await wide.evaluate(() => window.postMessage({type:'workflow',sequence:-1,ticket:-1,data:null}, '*'))
    await header.click()
    assert.equal(await wide.evaluate('messages.at(-1).ticket'), ticketBefore)
    await wide.setViewportSize({width: 510,height:940})
    await shot(wide,'workflow-breakpoint')
    const overlaps = await wide.locator('.wf-step').evaluateAll(els => {
      const boxes = els.map(n => n.getBoundingClientRect())
      return boxes.some((a,i)=>boxes.slice(i+1).some(b => a.left<b.right && b.left<a.right && a.top<b.bottom && b.top<a.bottom))
    })
    assert.equal(overlaps,false)
    assert.ok(await wide.locator('.viewport').evaluate(e => e.scrollWidth <= e.clientWidth))
    assert.deepEqual(errors, [])
    console.log('Workflow UI tests passed')
  } catch(error) {
    console.error(errors)
    throw error
  } finally {
    await browser.close()
  }
}
test().catch(error=>{console.error(error);process.exitCode=1})
