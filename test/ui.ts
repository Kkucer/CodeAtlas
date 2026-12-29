import { chromium } from 'playwright-core'
import { readFileSync, mkdirSync } from 'node:fs'
import assert from 'node:assert/strict'
import { parse } from '../src/parse'
import { Project } from '../src/project'

async function test() {
  const project = new Project(['main.py', 'pricing.py'].map(path => parse({
    path, root: 'shop', uri: path, text: readFileSync('examples/shop/' + path, 'utf8')
  })))
  const graph = project.graph()
  const current = 'pricing.py/Cart/checkout'
  mkdirSync('.test-output', {recursive: true})
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 300, height: 620 }, deviceScaleFactor: 2 })
    page.setDefaultTimeout(3500)
    const errors: string[] = []
    page.on('pageerror', err => errors.push(err.message))
    await page.setContent(`<main id="app"></main><script>
      const messages = [];
      function acquireVsCodeApi() {
        return {postMessage: msg => messages.push(msg), getState: () => ({}), setState: state => {}}
      }
    </script>`)
    await page.addStyleTag({path: 'media/graph.css'})
    await page.addStyleTag({path: 'media/workflow.css'})
    await page.addScriptTag({path: 'media/workflow.js'})
    await page.addStyleTag({path:'media/testing.css'})
    await page.addScriptTag({path:'media/testing.js'})
    await page.addStyleTag({path: 'media/structure.css'})
    await page.addScriptTag({path: 'media/structure.js'})
    await page.addScriptTag({path: 'media/graph.js'})
    await page.evaluate(msg => window.postMessage(msg, '*'), {type:'update', graph, current, status:''})
    const active = page.locator('.active')
    await active.waitFor()
    assert.match(await active.innerText(), /checkout/)
    assert.ok(await page.locator('.links path').count() >= 3)
    await page.screenshot({path: '.test-output/dark.png'})
    await page.getByRole('button', {name: '展开 checkout'}).click()
    await page.locator('.row[data-id="pricing.py/Cart/checkout/amount"] .jump').click()
    assert.deepEqual(await page.evaluate('messages.at(-1)'), {type: 'jump', id: current + '/amount'})
    await page.getByRole('button', {name: '折叠 checkout'}).click()
    assert.equal(await page.locator('.row[data-id="pricing.py/Cart/checkout/amount"]').count(), 0)
    await page.getByRole('button', {name: '折叠 Calculator'}).click()
    assert.match(await page.locator('.row[data-id="pricing.py/Calculator"]').innerText(), /含关联/)
    await page.getByRole('button', {name: '展开 Calculator'}).click()
    await page.getByText('局部', {exact:true}).click()
    await page.locator('.center').waitFor()
    await page.screenshot({path: '.test-output/local.png'})
    assert.match(await page.locator('.row[data-id="main.py/receipt/total"]').innerText(), /接收结果/)
    await page.getByRole('button', {name:'展开 subtotal',exact:true}).click()
    assert.ok(await page.locator('.flow .branch .row').count() > 0)
    await page.getByRole('button', {name:'折叠 subtotal',exact:true}).click()
    await page.getByRole('button', {name: '固定当前节点'}).click()
    await page.evaluate(() => window.postMessage({type: 'update', current: 'main.py/receipt'}, '*'))
    await page.getByText('已固定').waitFor()
    assert.match(await active.innerText(), /checkout/)
    await page.getByText('已固定').click()
    assert.match(await active.innerText(), /receipt/)
    await page.getByRole('button', {name: '搜索符号或文件'}).click()
    await page.locator('input').fill('subtotal')
    assert.equal(await page.locator('.row').count(), 1)
    await page.keyboard.press('Escape')
    await page.getByText('整体', {exact:true}).click()
    await page.addStyleTag({content: `:root{--vscode-sideBar-background:#f3f3f3;--vscode-sideBar-foreground:#3b3b3b;
      --vscode-descriptionForeground:#616161;--vscode-focusBorder:#0078d4;--vscode-textLink-foreground:#005fb8;
      --vscode-list-activeSelectionBackground:#0060c0;--vscode-symbolIcon-functionForeground:#652d90;
      --vscode-symbolIcon-variableForeground:#007acc;--vscode-symbolIcon-classForeground:#a05a00;
      --vscode-symbolIcon-fieldForeground:#067160;--vscode-tree-indentGuidesStroke:#c0c0c0}`})
    await page.setViewportSize({width: 220, height: 530})
    await page.screenshot({path: '.test-output/light.png'})
    assert.equal(await page.evaluate(() => document.body.scrollWidth), 220)
    await page.getByRole('button', {name: '全部折叠'}).click()
    assert.equal(await page.locator('.row').count(), 2)
    await page.getByRole('button', {name:'跟随编辑器'}).click()
    await active.waitFor()
    const updated = new Project([parse({uri:'main.py',root:'shop',path:'main.py',
      text:'def receipt(): return 2\ndef fresh(): return receipt()'})])
    await page.evaluate(graph => window.postMessage({type: 'update', graph, current:'main.py/receipt'}, '*'), updated.graph())
    await page.getByText('fresh', {exact:false}).waitFor()
    assert.equal(await page.locator('.row[data-id="pricing.py"]').count(), 0)
    await page.evaluate(() => window.postMessage({type: 'update', graph: {nodes:[], edges:[]}}, '*'))
    await page.getByText('还没有 Python 文件').waitFor()
    assert.deepEqual(errors, [])
    console.log('Sidebar interaction tests passed')
  } finally {
    await browser.close()
  }
}
test().catch(err => { console.error(err); process.exitCode = 1 })
