# Guard 0.7.3

**0.7.1 实测** · 与 v0.7.0 对照，在隔离宿主中完成 10 个文件的批量写入并查询结果，从 1,338.33 毫秒变为 1,165.47 毫秒，总耗时减少 12.9%。 测试平台为 Intel Mac。

**已支持 DSH 0.4.0-rc.2**，保留已列出的旧版。另在 0.4.1-alpha.1 的 Web 宿主验证了工具声明与批处理。

当会话禁用工具或切换 Shell 时，发给模型的工具清单会跟随当前可用范围更新。

0.6.11 优化了 Rust 文本内核在大文件中密集替换单个 ASCII 字符的处理，例如批量更换分隔符。仅当文件达到 256 KiB、只有一条规则，且预计平均每 16 字节至少匹配一次时启用。多条规则、稀疏匹配和多字节替换保留原算法。Python 回退、文件权限和批次记录格式不变。

**Guard · 执行守卫**　执行前检查工具可用性，成功后精简重复日志，失败时保留诊断。

同一个 Cordis 插件支持 **Windows 和 macOS**，目标是减少 Token、减少不可用工具调用、提高效率、减少执行轨迹中的实际失败。通过当前会话的 Shell 验证、工具可用性过滤和成功输出精简实现；批量文件与办公工具用于合并零碎调用。安装标识仍为 `dsh-windows-guard`，原 ID 和配置继续使用。

## 工具可用性与输出

- **调用前过滤**：缺少或禁用 `load_workspace_dependencies` 时，两个批处理工具从模型清单隐藏，依赖恢复后重新提供。新版宿主的 `when` 可用性条件继续生效；Native 与 PTC 使用相同过滤结果。
- **已知 MCP 断连**：宿主发布连接状态时，Guard 记录已确认的工具实例。断连后在下一轮调用前隐藏该实例的工具，连接恢复并注册新工具后立即重新提供。
- **断连避让**：宿主提供结构化错误时，只认可 McpToolError 的 MCP_SERVER_UNAVAILABLE 和 MCP_CONNECTION_CLOSED。没有错误码时，MCP 工具返回明确的 `Not connected` / `MCP error -32000: Connection closed` / `MCP error -32000: Not connected`，或 rc.3 的 `Error: MCP connection closed`、`SdkError: Error: MCP connection closed`、`Error: Not connected` 时，当前 Agent 暂时隐藏该工具 30 秒；再次断连逐次加倍，最多 5 分钟。冷却结束只恢复候选，不发起请求。连接重新注册、工作目录或沙箱环境变化会清除旧判断；卸载守卫立即恢复。
- **成功输出精简**：重复日志支持 1–8 行的连续重复块，保留所有不同内容与重复次数。整批成功时，相同校验结果只显示一次。各项结果不同时，足够精简的回执用两列按原顺序列出每个目标及其结果。通过回执中的 `details` 可查询完整状态，PTC 也可直接读取完整的 `items`。
- **失败如实呈现**：普通参数错误、业务错误、超时、权限拒绝不触发 MCP 冷却。符合条件的部分完成回执集中呈现失败和未完成项，完整明细可按 ID 查阅。不会自动重放调用、安装依赖、卸载插件或扩大权限。

宿主未提供状态、Guard 尚未确认连接或工具归属不明确时，仍按首次明确的断连诊断进入冷却。第三方插件的其他健康状态由宿主管理。

## 安装

支持 DSH **0.2.1-rc.4 / 0.2.2-rc.1 / 0.2.2-rc.3 / 0.2.2-rc.4 / 0.2.2-rc.5 / 0.3.0-rc.1 / 0.3.0-rc.2 / 0.3.0-rc.3 / 0.3.0-rc.4 / 0.4.0-rc.1 / 0.4.0-rc.2 / 0.4.1-alpha.1**，Node **24.9+**。批处理需要当前会话提供 `subprocess`、沙箱策略及 `load_workspace_dependencies`；桌面版自带的 Python/Office 运行时可直接使用。PDF 读写库随插件附带，不修改全局 Python。转换和公式重算使用宿主启用的 LibreOffice Kit；旧版宿主可通过 Office 技能提供引擎路径。

优先使用 DSH 插件管理器原位安装 `dsh-windows-guard-0.7.3.tgz`，按宿主提示加载更新。需要使用命令行安装时，在宿主空闲并正常退出后执行：

macOS：

```sh
dsh plugin --profile desktop add ./dsh-windows-guard-0.7.3.tgz
```

Windows PowerShell：

```powershell
$bundlePath = (Resolve-Path -LiteralPath '.\dsh-windows-guard-0.7.3.tgz').Path
dsh.cmd plugin --profile desktop add "$bundlePath"
```

重新打开 DSH 并新建会话。如果找不到 `dsh` / `dsh.cmd`，先在桌面设置中启用命令行入口。Web 用户将 profile 改为 `web`。更新原实例不会迁移或删除用户设置、会话、文件及办公库。

## Shell 行为

- 通过当前会话实际绑定的执行器运行有超时的只读探测，继承工作目录与沙箱策略；失败工具从 Native/PTC 清单移除，旧名称也不能绕过执行守卫。
- Windows 保留 PowerShell 方言、版本、工作目录及已确认缺失命令检查。
- macOS 根据实际 Bash 版本给出兼容提示，提示查询命令位置及 GNU/BSD 参数差异，不假定登录 shell、Homebrew 或 PowerShell 已存在。
- 只折叠可证明更短的成功重复输出，原始结构化 stdout/stderr 保留。原有超时退避与会话缓存继续生效。
- Linux/WSL 中独立运行的 Linux 版 DSH 仍跳过本插件。持久终端和独立第三方执行器不冒充标准 shell 验证对象。

## 批量文件：`guard_file_batch`

支持明确列出的普通文件：复制、同磁盘移动/重命名、UTF-8 精确替换。路径相对当前会话目录，也可传入该目录内的绝对路径。目标目录会按需创建。

```json
{
  "action": "run",
  "operations": [
    { "kind": "copy", "source": "资料/说明.txt", "destination": "归档/说明.txt" },
    { "kind": "rename", "source": "旧名称.txt", "destination": "新名称.txt" },
    { "kind": "replace_text", "source": "记录.txt", "edits": [
      { "oldText": "待处理", "newText": "已处理", "count": 3 }
    ] }
  ]
}
```

多个文件使用相同的替换规则时，在 `run` 中只提交一次 `edits` 和明确的 `files`，不要同时传 `operations`。每个文件分别验证匹配次数，续做使用原批次保存的规则。

```json
{
  "action": "run",
  "files": ["资料/一组.txt", "资料/二组.txt"],
  "edits": [{ "oldText": "待处理", "newText": "已处理", "count": 1 }]
}
```

整批先检查路径、目标冲突与文本匹配数量，再串行修改。已存在的目标不覆盖。重叠、相互依赖、仅大小写/Unicode 拼写不同的目标应拆成明确的顺序批次。同一文件的多处文本修改放在一项 `edits` 中，按数组顺序匹配。二进制文件不能作为文本替换，UTF-8 BOM 和换行保持原样。

带有对应平台 Rust 库的安装包，会在原有沙箱进程里加速 256 KiB 及以上文件的精确文本替换。小文件、库不可用及部分编码边界走原有 Python 实现。

纯复制批次只重新编码发生变化的文件记录。每项复制前后仍各自写入完整的恢复记录。

默认 `onError: "stop"`，失败后停止后续写入。独立项目可显式使用 `onError: "continue"`；效果不确定仍会停止。每批最多 100 项，单文件/输出最多 64 MiB，请求最多 2 MiB，批处理限时 120 秒。DSH 0.3 和 0.4 的注册表接口首次准备内置运行环境的时间单独计算，准备期间仍可取消。跨磁盘移动会在执行前拒绝；可先复制并核对，再单独处理源文件。

## 办公文档：`guard_office_batch`

| action | 格式与行为 |
| --- | --- |
| `inspect` | 识别 xlsx/docx/pptx/pdf，说明复杂对象或不支持的格式 |
| `read` | Excel 指定表与行、Word 段落/表格文本、PPT 页及对象、PDF 文本与页码；按 `offset`/`limit` 分页 |
| `edit` | Excel 单元格/字段；Word 字段、精确替换、表格单元格；PPT 字段、精确替换、图片 |
| `merge` | Excel 按明确键合并选定数据表，或按输入顺序合并 PDF |
| `split` | 按明确页码选择 PDF 页面，每个输出单独列出 |
| `export_pdf` | 用宿主引擎将 xlsx/docx/pptx 转为 PDF |
| `recalculate` | 用宿主引擎重算 xlsx 公式并检查结果 |

默认输出到会话目录的 `guard-output/`，保持原件。用每项 `output` 或顶层 `output` 指定位置，目标不能已经存在。只有用户已明确要求覆盖时才使用 `overwrite: true`；这仅覆盖源文件本身，不覆盖其他已有文件。

一次 `edit` 可以将共用规则放在顶层 `parameters`。单份文件可提供自己的参数覆盖同名字段，或分别设置适合各格式的参数。

```json
{
  "action": "edit",
  "files": [
    { "path": "统计.xlsx", "parameters": {
      "cells": [{ "sheet": "统计", "cell": "B2", "value": 42 }]
    } },
    { "path": "通知.docx", "parameters": {
      "fields": { "姓名": "张三" },
      "tables": [{ "table": 1, "row": 2, "column": 1, "value": "已确认" }]
    } },
    { "path": "演示.pptx", "parameters": {
      "fields": { "标题": "月度进展" },
      "pictures": [{ "slide": 1, "shape": 3, "image": "新图.png" }]
    } }
  ]
}
```

`fields` 替换 `{{姓名}}` 这样的模板占位符，字段必须存在。`replacements` 使用 `{oldText,newText,count}`，必须符合预期匹配数量。Word 普通文本替换保留未修改 run 的格式；模板字段跨 run 时，替换内容沿用起始 run 的样式。表格、幻灯片、对象及 PDF 页码从 1 开始；读取分页 `offset` 从 0 开始，`limit` 为 1–100。

Excel 合并要求所有选定表的表头一致：

```json
{
  "action": "merge",
  "files": [{ "path": "一组.xlsx" }, { "path": "二组.xlsx" }],
  "output": "汇总.xlsx",
  "parameters": { "sheet": "数据", "key": "编号", "duplicate": "error" }
}
```

重复键默认报错，也可明确选择 `first` 或 `last`。合并选定表，第一本工作簿作为模板；其他工作簿的其他工作表不被合入。普通行内公式随移动行调整引用，跨行、跨表、固定行、动态引用公式及复杂表对象需要单独处理。单元格的数据类型与样式分别复制，普通文本不会因以 `=` 开头而变成公式。合并的参数和输出位置放在顶层。

PDF 拆分允许同一原件产生多个明确输出：

```json
{
  "action": "split",
  "files": [
    { "path": "总文档.pdf", "output": "第一部分.pdf", "parameters": { "pages": [1, 2] } },
    { "path": "总文档.pdf", "output": "第二部分.pdf", "parameters": { "pages": [3, 4] } }
  ]
}
```

## 结果与续做

结果必须检查 `status`、`counts` 及 `items` 或 `exceptions` 中的状态。

- `completed`：本批全部完成；`skipped`：已确认内容没有变化。
- `failed`：该项失败；`pending`：尚未处理。
- `uncertain`：可能产生了效果，先核对目标；不会盲目重放。
- 批次 `partial` 表示尚未完整完成，不能报告全部成功。

至少 8 项且能显著缩短回执时，全部一致成功的批次用 `targets` 保留顺序，部分完成的批次在 `exceptions` 中保留所有失败、未确认及待处理项和原因。`details` 指向同一工具的完整状态查询。`resumeAfterFix` 是解决原因后的续做参数，存在未确认项时先核对效果。PTC 程序仍能读取完整结构化值。`compactOutput: false` 可关闭输出精简。

中断、超时或响应丢失后，先用原工具查询：

```json
{ "action": "list" }
```

从结果取得 ID，再查看或继续：

```json
{ "action": "status", "id": "原批次ID" }
```

```json
{ "action": "resume", "id": "原批次ID" }
```

`list` 每页 20 个批次，可用返回的 `nextOffset` 继续。`resume` 只能使用原会话、原目录、原工具和原操作；已完成项不重放。源文件发生变化会拒绝继续修改。未确认项只有核对到原输出才标记完成，否则保留 `uncertain` 并停止。

最小执行记录存放在工作区 `.dsh-guard/`，包含路径、操作参数和逐文件状态，不复制整份源文档；替换/填充文本可能存在参数中。请把该目录加入工作区 Git 忽略。记录用于本地续做，不是防篡改保险箱；外部进程任意篡改文件或记录不在保证范围内。

## 保留边界

- 修改先准备完整输出、重新打开校验，再发布到目标。单文件完整写入不等于整批文件具备全有或全无的事务保证。
- 守卫继承 DSH 权限、沙箱、取消与宿主工具限制；缺少执行器或运行时就说明原因，不自行安装软件、放宽权限或切换到无沙箱。
- 普通复制保留文件内容与权限位；不承诺复制所有 ACL、扩展属性或资源叉。只支持普通文件，不递归处理目录，不经过符号链接/目录联接。
- 旧 Office 格式、宏、加密、签名、嵌入对象、复杂图表与外部链接等需要适用的独立工作流，不默认覆盖。
- 写入公式不是重算。`formulaRecalculated` 单独报告；`visualChecked: false` 表示尚未检查外观。外观修改应再用宿主的 Office 渲染工具查看相关页面。
- PDF 无文本页可能是扫描件或空白页，本版不执行 OCR。读取结果的 `complete`/`nextOffset` 说明当前范围是否已读完。
- 这些保证覆盖受管批处理入口；不能仅凭提示词为任意自写 shell/Python 脚本提供相同保证。

## 配置

原有配置继续有效，`denyTools` 可包含两个新增工具的完整名称：

```yaml
- id: dsh-windows-guard
  config:
    denyTools: []
    probeTimeoutMs: 5000
    compactOutput: true
```

## 开发验证

用稳定版 Rust 执行 `npm run build:native`，为当前平台生成文本替换库。可在命令末尾传一个或多个 Rust 目标，例如 `npm run build:native -- x86_64-apple-darwin aarch64-apple-darwin`。跨编译需要目标标准库及相应的 SDK 或链接器。打包前可用 `DSH_GUARD_TEST_RUST=1 npm test` 要求当前平台加载并验证原生库。

```sh
npm ci
python -m pip install -r test/requirements.txt
npm test
npm run bench
npm pack
npm run verify:macos
```

`DSH_TEST_PYTHON` 可指定测试解释器，`DSH_TEST_OFFICE_CLI` 可指定已安装的官方 CLI。Mac 默认使用已安装 DSH 的运行时；Windows 的 shell 专项可运行 `npm run verify:windows`。原有 Windows CI 增加了办公测试所需的 Python 依赖。

验证使用真实临时文件和官方 DSH 工具管线，不调用模型 API。真实 OS 沙箱、Windows 专项和安装结果必须分别说明，不能用模拟执行器代替真机验收。`bench` 对相同固定任务比较启用/关闭守卫后的工具输入、结果长度、调用与失败次数；MCP 用确定的断连诊断模拟传输失败。字符数不等于 Token，可用 `scripts/count_tokens.py` 和指定版本的 [DeepSeek 官方分词器](https://api-docs.deepseek.com/quick_start/token_usage/) 复现计数。历史说明见 [Windows 0.1.4](docs/windows-0.1.4.md)。

在 DSH 0.2.2-rc.4 SDK 下，用 `node scripts/compare-versions.js <解包后的-0.5.3-目录> <report.json>` 交替运行两版的共享替换、批次续做和真实本地 MCP 断连。报告包含各轮耗时、工具失败及单项失败，`python scripts/count-comparison.py <tokenizer.json> <report.json>` 统计工具说明、入参和回执的 Token。

PDF 库的来源与许可证见 [vendor 说明](src/office/vendor/README.md)。
