# AI Git Commit Message Generator

一个 VS Code 插件，通过 AI 自动分析 Git 暂存区的变更，生成符合规范的中文提交消息。

## 功能特点

- 🎯 自动分析暂存区的 diff 内容
- 🤖 支持 Anthropic `Messages`、OpenAI `Chat Completions` / `Responses` 及兼容 API
- 📝 生成符合 Angular 规范的提交消息
- 😊 自动添加对应的 emoji 前缀
- 🗂️ 支持多仓库 / monorepo 场景，优先锁定当前点击的 Git 子库
- ⚡ 一键生成，自动填入 SCM 输入框，支持实时预览
- 🔍 附带改动所在函数的上下文，并按运行行为判定 type，减少把缺陷修复误判为样式调整
- 🧹 锁文件、构建产物、已删除文件只发送摘要，节省请求量
- 💡 可在输入框先写一句提交意图，生成时作为参考；参考分支名和近期提交风格
- 🏷️ 支持候选标题选择、分支 issue 自动引用、中英文输出
- ⌨️ 快捷键 `Cmd+Alt+G`（Windows/Linux 为 `Ctrl+Alt+G`），也可在“暂存的更改”分组上直接点击

## 安装

### 从 VSIX 安装

1. 下载 `.vsix` 文件
2. 在 VS Code 中按 `Cmd+Shift+P`
3. 输入 "Install from VSIX" 并选择下载的文件

### 从源码构建

```bash
# 安装依赖
pnpm install

# 编译
pnpm run compile

# 打包
pnpm run package
```

## 配置

在 VS Code 设置中搜索 "generateGitCommit" 进行配置：

| 配置项 | 说明 | 默认值 |
|--------|------|--------|
| `apiEndpoint` | AI API 地址，支持 base URL 或完整端点；仅支持用户设置 | `https://api.openai.com/v1` |
| `apiMode` | 接口模式：`auto` / `anthropic` / `openai-chat` / `openai-responses` | `auto` |
| `chatCompletionsDelivery` | 正文获取策略：`non-stream-first` / `stream-first` | `non-stream-first` |
| `apiKey` | AI API 密钥（明文，仅支持用户设置），建议改用“设置 AI API Key”命令 | - |
| `model` | 使用的模型名称 | `gpt-4o-mini` |
| `thinkingEnabled` | 是否发送当前接口模式的内置思考参数 | `true` |
| `thinkingEffort` | 思考强度，支持值由模型和服务商决定 | `medium` |
| `requestBodyOverrides` | 按接口模式深度合并的自定义请求体字段 | `{}` |
| `customPrompt` | 自定义 Diff 分析 Prompt | - |
| `outputTemplate` | 输出模板（支持 `{title}`、`{changes}`、`{files}`） | - |
| `titleLengthRange` | 标题长度目标：`10-20` / `20-35` / `35-50` | `20-35` |
| `descriptionLengthRange` | 单条描述长度目标：`10-25` / `20-50` / `40-80` / `80-130` | `20-50` |
| `maxOutputTokens` | 单次请求最大输出 token 数 | `10000` |
| `redactPatterns` | diff、提交意图、分支名和近期提交的脱敏正则列表 | 预置常见模式 |
| `maxDiffLength` | 单次分析的最大 diff 长度，超出后自动分段 | `20000` |
| `diffMergeMode` | 分段结果归并方式：`local` / `remote` | `local` |
| `diffConcurrency` | 分段分析与远程归并并发数（`1-10`） | `3` |
| `mergeModel` | 远程归并模型，留空继承 `model` | - |
| `mergeRetryCount` | 远程归并底层请求和完整批次重试次数 | `5` |
| `mergePrompt` | 自定义远程归并 Prompt | - |
| `retryCount` | 底层请求和每个 Diff 分段完整分析的重试次数 | `5` |
| `retryStatusCodes` | 触发底层 HTTP 立即重试的状态码列表 | `408, 429, 500, 502, 503, 504` |
| `requestTimeoutMs` | 超时（毫秒）：非流式为单次请求全流程，流式为连续未收到数据的最长时间 | `60000` |
| `diffContext` | diff 上下文：`function`（附带完整函数）/ `standard`（默认 3 行） | `function` |
| `summaryOnlyPatterns` | 只发送摘要的文件 glob 列表，`[]` 关闭 | 锁文件、`*.min.*`、`dist/**` 等 |
| `compactDeletedFiles` | 删除的文件只发送文件头和删除行数 | `true` |
| `useInputAsHint` | 将输入框已有内容作为提交意图参考 | `true` |
| `recentCommitCount` | 参考最近提交的 scope 与措辞，`0` 关闭 | `10` |
| `appendIssueFooter` | 分支名含 issue 编号时追加 `Refs:` 引用 | `true` |
| `titleCandidateCount` | 候选标题数量（`1-5`），大于 1 时额外请求一次，选定标题后才写入输入框 | `1` |
| `language` | 主题与描述语言：`zh-CN` / `en` | `zh-CN` |
| `confirmChunkThreshold` | 分段数超过该值时先确认，`0` 关闭 | `5` |
| `streamToInputBox` | 生成过程中是否将正文实时写入输入框，仅单段 diff 且 `titleCandidateCount` 为 1 时生效；关闭时在通知中预览，完成后一次性写入 | `false` |

### API Key 与安全

- 推荐在命令面板执行 `Git: 设置 AI API Key`，Key 会保存到系统安全存储，不写入 `settings.json`；留空提交可清除。未配置时，首次生成会自动弹出输入框。
- 仍兼容 `generateGitCommit.apiKey` 明文配置，且优先于安全存储；检测到明文时会提示迁移。安全存储不随设置同步到其他设备。
- `apiEndpoint` 和 `apiKey` 只读取用户设置，工作区 `.vscode/settings.json` 中的值不生效，避免仓库改写请求地址后获取 Key 和代码。
- 默认脱敏规则覆盖私钥、常见平台 Key、密码类赋值和连接串密码。自定义 `redactPatterns` 会整体替换默认规则，正则匹配无法保证识别所有敏感信息。

### 思考配置

开启 `thinkingEnabled` 后，插件按实际接口模式发送对应参数：

| 接口模式 | 思考参数 | 输出上限 |
|----------|----------|----------|
| `openai-responses` | `reasoning.effort`，并请求 `summary: auto` | `max_output_tokens` |
| `openai-chat` | `reasoning_effort` | `max_completion_tokens` |
| `anthropic` | `thinking.type: adaptive` 与 `output_config.effort` | `max_tokens` |

- 开启内置思考时默认不发送 `temperature`，避免推理模型拒绝非默认采样参数。
- 关闭内置思考时不发送思考字段，默认发送 `temperature: 0.2` 以降低类型判定的随机性，可通过 `requestBodyOverrides` 覆盖。
- 上游明确拒绝内置思考字段时，插件会移除这些字段并自动重试一次，本次会话内不再重复探测；无效思考强度仍直接报错。
- 接口返回的思考摘要会完整打印到临时的“AI Git Commit 思考”输出通道，每次生成前自动清空，不写入插件日志文件。
- OpenAI 和 Anthropic 返回的是思考摘要或 Token 统计，不是原始思维链。
- OpenAI 官方 Chat 流式请求会获取 reasoning Token；兼容端点默认不发送 `stream_options`，需要时可通过 `requestBodyOverrides` 配置。
- Anthropic 官方用量将思考计入 `output_tokens`，不提供独立的思考 Token 字段。

`requestBodyOverrides` 可覆盖当前模式的非核心字段或注入兼容网关参数：

```json
{
  "generateGitCommit.thinkingEnabled": false,
  "generateGitCommit.requestBodyOverrides": {
    "openai-chat": {
      "thinking": {
        "enabled": true
      },
      "reasoning_level": "medium"
    }
  }
}
```

`model`、`messages`、`input`、`stream` 是受保护字段，JSON 覆盖中的同名字段会被忽略。

### 模型长度计算

- 内置分析和归并 Prompt 的长度会随标题、描述档位以及文件数量变化。
- 实际输入还包含文件清单、展开后的输出模板、Diff 分段或待归并结果；日志会记录每次请求的实际 Prompt 字符长度。
- `maxDiffLength` 使用 JavaScript UTF-16 长度计算，中文通常占 1，emoji 等字符可能占 2；该字符数不等于模型 token 数。
- 请求默认允许最多 `10000` 个输出 token。应确保“实际输入 token + maxOutputTokens”不超过所选模型上下文窗口，并以模型服务商的 tokenizer 结果为准。
- 部分模型或兼容服务不支持 `10000`，遇到参数错误时请调低 `maxOutputTokens`。
- 使用 `customPrompt`、`mergePrompt` 或较长 `outputTemplate` 时，需要相应降低 `maxDiffLength`。
- 填写 `customPrompt` 或 `mergePrompt` 后，自定义 Prompt 优先，不再应用标题和描述长度档位。

### 配置示例

**使用 OpenAI：**
```json
{
  "generateGitCommit.apiEndpoint": "https://api.openai.com/v1",
  "generateGitCommit.apiMode": "auto",
  "generateGitCommit.apiKey": "sk-xxx",
  "generateGitCommit.model": "gpt-4o-mini"
}
```

**使用 Anthropic：**
```json
{
  "generateGitCommit.apiEndpoint": "https://api.anthropic.com",
  "generateGitCommit.apiMode": "anthropic",
  "generateGitCommit.apiKey": "sk-ant-xxx",
  "generateGitCommit.model": "claude-sonnet-5"
}
```

**使用 DeepSeek：**
```json
{
  "generateGitCommit.apiEndpoint": "https://api.deepseek.com/v1",
  "generateGitCommit.apiMode": "auto",
  "generateGitCommit.apiKey": "sk-xxx",
  "generateGitCommit.model": "deepseek-chat"
}
```

**强制使用 OpenAI Responses API：**
```json
{
  "generateGitCommit.apiEndpoint": "https://api.openai.com/v1",
  "generateGitCommit.apiMode": "openai-responses",
  "generateGitCommit.apiKey": "sk-xxx",
  "generateGitCommit.model": "gpt-4o-mini"
}
```

**优先使用流式正文提取：**
```json
{
  "generateGitCommit.apiEndpoint": "https://www.linkflow.run/v1/chat/completions",
  "generateGitCommit.apiMode": "openai-chat",
  "generateGitCommit.chatCompletionsDelivery": "stream-first",
  "generateGitCommit.apiKey": "sk-xxx",
  "generateGitCommit.model": "gpt-5.4"
}
```

**自定义输出模板：**
```json
{
  "generateGitCommit.outputTemplate": "{title}\n\n变更内容：\n{changes}\n\n涉及组件：\n{files}"
}
```

**配置生成详细度：**
```json
{
  "generateGitCommit.titleLengthRange": "20-35",
  "generateGitCommit.descriptionLengthRange": "20-50",
  "generateGitCommit.maxOutputTokens": 10000
}
```

**自定义脱敏正则：**
```json
{
  "generateGitCommit.redactPatterns": [
    "sk-[A-Za-z0-9]{16,}",
    "eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+"
  ]
}
```

**自定义重试与超时：**
```json
{
  "generateGitCommit.retryCount": 5,
  "generateGitCommit.retryStatusCodes": [408, 429, 500, 502, 503, 504],
  "generateGitCommit.requestTimeoutMs": 60000
}
```
`retryStatusCodes` 填 HTTP 状态码数组即可；如需关闭按状态码重试可设为 `[]`（仍会对网络/超时重试）。

**配置超长 Diff：**
```json
{
  "generateGitCommit.maxDiffLength": 20000,
  "generateGitCommit.diffMergeMode": "remote",
  "generateGitCommit.diffConcurrency": 3,
  "generateGitCommit.mergeModel": "gpt-4o-mini",
  "generateGitCommit.mergeRetryCount": 5,
  "generateGitCommit.mergePrompt": ""
}
```

- Diff 超过 `maxDiffLength` 时优先按文件边界无损分段，单个文件超限时继续按行切分，不再截断内容。
- `local` 模式按变更行数选出主导 type 的分段标题，并直接拼接各段文件描述；`remote` 模式使用归并模型分批递归归并。
- 分段数超过 `confirmChunkThreshold` 时会先弹窗确认，可在此时取消以避免大量请求。
- 每个分段和归并批次独立计算完整重试次数，已成功结果在本次生成中不会重复请求。
- 模型输出需包含标题和当前分段每个文件的变更描述，缺失时会重试；标题有效但仍遗漏文件时，使用已有分段描述或 `[未分类]` 兜底。
- 同一时间只会运行一个生成任务，所有 Diff 分段返回完整结果后才会开始归并。
- 任一分段或远程归并请求重试耗尽后，整个生成流程失败，不会写入不完整的提交消息。
- Diff 只有一段时不会触发额外的远程归并请求。

**接口选择规则：**
- `apiMode = auto` 时，若 `apiEndpoint` 已明确写成 `/v1/chat/completions` 或 `/v1/responses`，插件直接按该端点发送请求。
- `apiMode = auto` 且只填写 base URL（如 `https://api.openai.com/v1`）时，官方 OpenAI 默认走 `/v1/responses`，其他 OpenAI-compatible 服务默认走 `/v1/chat/completions`。
- Anthropic 不参与 `auto` 判断；使用 Messages API 时需显式设置 `apiMode = anthropic`，base URL 会自动补全 `/v1/messages`。
- 如代理或兼容服务支持 Responses，但域名不是 `api.openai.com`，请显式设置 `apiMode = openai-responses` 或填写完整 `/v1/responses` 端点。
- 旧配置值 `chat-completions`、`responses` 会自动映射为 `openai-chat`、`openai-responses`。
- 检测到官方 OpenAI 端点且使用 OpenAI 模式时，插件会自动附带 `store: false`，避免默认保存提交 diff 等请求内容。

**正文获取策略：**
- `chatCompletionsDelivery = non-stream-first` 时，Anthropic 和 OpenAI Chat 优先读取普通 JSON；响应缺少正文时再回退到 `stream: true`。
- `chatCompletionsDelivery = stream-first` 时，三种接口均优先读取流式增量内容；流式失败或无正文时再回退到普通 JSON。
- 未显式设置该项时，单段 diff 为支持实时预览会优先使用流式。

**重试说明：**
- 遇到可重试状态码时会先释放响应体，再等待后重试，避免连接占用。
- 若服务端返回 `Retry-After`，会优先遵从该等待时间（与退避时间取更大值）。
- `retryStatusCodes` 仅控制底层 HTTP 立即重试；服务端错误、网络异常、超时、坏 JSON、空正文和字段缺失会触发完整分段或归并批次重试。
- 鉴权失败、参数或地址错误等 4xx（408、409、425、429 及 `retryStatusCodes` 中的状态码除外）和输出截断不会重试，直接提示原因。
- 完整重试与底层重试会嵌套；`stream-first` 且 `retryCount = 5` 时，单段极端最多可发起 `72` 次 HTTP 请求。
- 生成期间可点击状态栏的“取消生成”或通知上的取消按钮，点击后会中止仓库选择、请求、退避等待和后续分段。

## 使用方法

1. 在项目中进行代码修改
2. 使用 `git add` 将变更添加到暂存区（未暂存时会询问是暂存全部还是只分析未暂存改动）
3. 可选：在提交输入框先写一句意图，如“修复登录后不跳转”，生成时会作为参考
4. 点击以下任一位置的按钮，或按 `Cmd+Alt+G` / `Ctrl+Alt+G`：
   - 状态栏左侧的 "✨ 生成提交" 按钮
   - 源代码管理面板标题栏的 ✨ 图标
   - “暂存的更改”分组右侧的 ✨ 图标
   - 多仓库场景下，如无法自动判断目标仓库，会先弹出仓库选择框
5. 等待 AI 生成提交消息，右下角通知会显示进度和正文预览，状态栏同步显示分段进度
6. 生成期间输入框保持为空，完成后一次性填入完整消息；生成失败或取消时恢复输入框原有内容

**生成准确性相关说明：**
- type 按代码运行行为判定：纠正错误行为（判空、条件、字段、界面错位等）归为 `fix`，CSS 与界面改动不会归为 `style`。
- 全部文件都是文档、测试、CI 配置或锁文件时，直接判定为 `docs` / `test` / `ci` / `build`。
- 模型输出的 emoji 与 type 不匹配时自动按对照表校正。
- 近期提交只参考 scope 和措辞，发送前会去掉 emoji 和 type，避免历史误判影响本次结果。
- 默认不会在生成中途写入输入框，避免提前点击提交时提交不完整的消息；开启 `streamToInputBox` 可恢复逐字写入，此时请等生成完成后再提交。
- 实时预览需要流式响应，仅在单段 diff 时生效，三种接口均支持；显式设置 `chatCompletionsDelivery = non-stream-first` 时不会为预览改走流式。
- 输入框内容作为意图时会忽略完整的生成结果（含“变更内容：”等段落）和合并/回滚预填消息，标题行会去掉 emoji 和 type。
- 填写 `customPrompt` / `mergePrompt` 后不再使用内置的 type 判定规则，但补充信息（意图、分支、确定性 type）仍会附加。

## 提交消息格式

生成的提交消息遵循以下格式：

```
<emoji> <type>(<scope>): <主题>

变更内容：
- [新增] <文件路径>：<变更描述>
- [修改] <文件路径>：<变更描述>

涉及组件：
- <文件路径>
```

- 变更类型固定为 `[新增]`、`[修改]`、`[删除]`、`[重命名]`。
- 同一文件包含多类变更时会输出多行；缺失或未知标签显示为 `[未分类]`。

### Emoji 与 Type 对照表

| Emoji | Type | 说明 |
|-------|------|------|
| 🎉 | init | 项目初始化 |
| ✨ | feat | 新功能（新增接口、配置、组件、交互或页面） |
| 🐞 | fix | Bug 修复（纠正错误行为，含界面显示异常） |
| 📃 | docs | 文档变更 |
| 🌈 | style | 代码格式（仅空白、缩进等，CSS 与界面改动不属于此类） |
| 🦄 | refactor | 代码重构（运行行为不变） |
| 🎈 | perf | 性能优化（运行结果不变） |
| 🧪 | test | 测试相关 |
| 🔧 | build | 构建系统 |
| 🐎 | ci | 持续集成 |
| 🐳 | chore | 其他杂项 |
| ↩ | revert | 回滚提交 |

## 常见问题

### API Key 在哪里获取？

- Anthropic: https://console.anthropic.com/settings/keys
- OpenAI: https://platform.openai.com/api-keys
- DeepSeek: https://platform.deepseek.com/api_keys
- 智谱: https://open.bigmodel.cn/usercenter/apikeys

### 为什么提示"没有暂存的变更"？

暂存区和工作区都没有变更时才会提示。暂存区为空但工作区有修改时，会弹窗询问：
- **暂存全部并生成**：执行 `git add -A`（包含未跟踪的新文件）后生成；
- **分析未暂存改动**：只读取已跟踪文件的修改，不包含新文件，也不改动暂存区。

存在未解决的合并冲突时不会执行暂存，需先解决冲突。

### 支持哪些 AI 服务？

支持 Anthropic 官方的 `Messages API`、OpenAI 官方的 `Responses API`、`Chat Completions API`，以及对应兼容服务，包括但不限于：
- Anthropic Claude
- OpenAI (GPT-4, GPT-3.5)
- DeepSeek
- 智谱 GLM
- 通义千问
- 月之暗面 Kimi

### OpenAI 支持 `/v1/responses` 吗？

支持，而且 OpenAI 官方已经把 `Responses API` 作为新项目的推荐接口；`Chat Completions` 仍可继续使用。这个插件现在两种都兼容。

## 许可证

MIT License
