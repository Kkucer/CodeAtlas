# CodeAtlas · Python 代码地图

在 VS Code 中读 Python 代码时，把鼠标停在标识符上看中文解释，或在侧边栏沿着调用关系找到相关代码。扩展自带解析器，在本地做静态分析，不运行项目代码，也不会把源码发送到外部服务。

<p>
  <img src="docs/dark.png" width="300" alt="深色主题下的整体架构，当前正在编辑 checkout">
  <img src="docs/local.png" width="300" alt="checkout 的上游引用和下游依赖">
  <img src="docs/light.png" width="220" alt="浅色主题下的窄侧边栏">
</p>

## 安装

使用 VS Code 1.90 或更高版本。已有 VSIX 安装包时，打开扩展面板的「…」菜单，选择「从 VSIX 安装…」，选中 `codeatlas-python-0.1.0.vsix`。安装后在活动栏打开 CodeAtlas。

从源码生成 VSIX 需要 Node.js 22 或更高版本和 npm。

```sh
npm ci
npm run package
```

## 用一个例子读懂调用链

1. 用 VS Code 打开 [examples/shop](examples/shop)，在 `main.py` 第 7 行悬停于 `checkout`。可以查看结算用途、参数、默认值、返回类型，以及定义和调用位置。点击定义链接进入 `pricing.py`。
2. 在 CodeAtlas 的「整体」中，蓝色选中行跟随当前函数，右侧连线标出可见的直接依赖与调用者。点左侧箭头折叠或展开，点名称跳转。文件右侧数字代表顶层定义数，其他节点的数字代表行号。
3. 在「局部」中，从 `checkout` 追踪调用方 `receipt`、税前计算 `subtotal` 和继承自 `Calculator` 的 `total`。点箭头继续追踪，点图钉固定当前节点。通过行尾的关系图按钮，可将任意符号设为中心。
4. 在 `pricing.py` 中修改 `checkout`，无需保存即可看到更新。编辑器右键菜单的「查看当前位置的依赖」可以直接打开局部图。

侧边栏支持搜索文件和符号、全部折叠、定位到编辑位置。用 Tab 聚焦节点，上下键移动，左右键展开或折叠，Enter 跳转。高亮与图标颜色跟随 VS Code 主题。

## 分析范围

- 支持 Python 源文件、未保存的 Python 文档、函数与类、实例属性、参数、局部变量、继承、常用导入与别名。文档字符串沿用源码原文，中文解释来自代码结构及常用内置函数说明。
- 优先显示显式类型标注。字面量、简单计算和可追踪的函数返回类型会标为推断。动态属性、复杂装饰器、通配导入、第三方包和运行时分派可能无法解析。索引中的调用关系只覆盖能定位到项目内符号的引用。
- 后台默认扫描最多 300 个 `.py` 或 `.pyw` 文件，跳过常见虚拟环境、依赖与构建目录。已打开的 Python 文件会额外纳入。单文件上限为 512 KiB，未打开的文件按 UTF-8 读取。达到上限、文件不可读或语法不完整时，底部会显示提示。
- 可在设置中调整 `codeAtlas.maxFiles`（1 至 3000），或关闭 `codeAtlas.hover` 来仅使用侧边栏。点击侧边栏标题旁的刷新按钮可重新扫描。

## 开发和验证

`npm ci` 后按 F5，可在扩展开发宿主中打开示例项目。

| 命令 | 检查内容 |
| --- | --- |
| `npm run check` | TypeScript 与侧边栏脚本语法 |
| `npm test` | 解析、类型推断、作用域与跨文件依赖 |
| `npm run test:ui` | 使用本机 Chrome 检查交互和深浅主题，并输出截图到 .test-output |
| `npm run test:host` | 在隔离的 VS Code 实例中验证悬停、跳转和未保存编辑 |
| `npm run package` | 构建可安装的 VSIX |
| `npm run test:vsix` | 在临时配置中安装 VSIX，重跑宿主测试 |

宿主测试默认使用 macOS 的 Visual Studio Code，可通过环境变量 `VSCODE_EXECUTABLE` 指定其他本机 VS Code 可执行文件，安装包测试另可用 `VSCODE_CLI` 指定命令行工具。解析器及其依赖的许可见 [第三方声明](THIRD_PARTY_NOTICES.txt)。
