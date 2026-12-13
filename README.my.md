# my-pi-acp 改造说明（相对原生 `svkozak/pi-acp`）

本仓库基于上游 [`svkozak/pi-acp`](https://github.com/svkozak/pi-acp)（`v0.0.36`）改造，重点面向 **Zed ACP 客户端** 补充了原生四模式切换（`Ask` / `Accept Edits` / `Bypass Permissions` / `Plan`）、Claude Code 风格的 Plan 工具流、ACP 原生多题表单卡片、Prompt Cache 保活机制以及静默启动。

所有扩展逻辑均随构建产物自带且**零外部运行时依赖**，无需额外安装 `pi-plan` 等第三方扩展，也无需手动拷贝文件到 `~/.pi/agent/extensions/`。

必须严格保持轻量+计划/权限模式+不破坏缓存

---

## 一、相对原生的核心改动

### 1. Zed 原生四模式（`Ask` / `Accept Edits` / `Bypass Permissions` / `Plan`）

通过 ACP `configOptions`（`category: "mode"`）在 Zed 模式下拉框中暴露四个独立模式（对齐 Claude Code 权限语义；新会话默认 `Bypass Permissions`，可在 Zed `default_config_options.mode` 自定义默认模式），同时保留旧版 `modes`（思考深度）字段的兼容性：

| 模式 (`id`)                                    | 定位             | 行为说明                                                                                                                                                                                                                                                                              |
| ---------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`Ask`** (`ask`)                              | 写前确认         | 工作区内 `read`/`grep`/`find`/`ls` 及只读 `bash`/`powershell` 自动放行；工作区内 `write`/`edit` 弹窗确认（支持一键升级为 `Accept Edits` 或 `Bypass Permissions`），非只读命令弹窗确认；访问工作区外路径统一触发外部路径确认卡。                                                       |
| **`Accept Edits`** (`acceptEdits`)             | 工作区自动读写   | 工作区内 `read`/`grep`/`find`/`ls`/`write`/`edit` 及只读 `bash`/`powershell` 全部自动放行；工作区内非只读 `bash`/`powershell` 仍弹窗确认；访问工作区外路径（含文件读写与引用外部路径的命令）触发原生 `requestPermission` 外部路径确认卡。                                             |
| **`Bypass Permissions`** (`bypassPermissions`) | 全量放行（默认） | 跳过所有权限与外部路径弹窗，工作区内外所有文件工具与命令直接执行。                                                                                                                                                                                                                    |
| **`Plan`** (`plan`)                            | 只读规划与审批   | 禁止修改工作区文件，仅允许读写当前会话专属计划文件 `~/.pi/agent/plans/<sessionId>.md`；工作区内只读检查自动放行，访问工作区外路径弹窗确认；通过 `ask_user_question` 与 `exit_plan_mode` 驱动提问与审批，审批支持切到 `Accept Edits`、`Bypass Permissions`、`Ask` 或留在 `Plan` 模式。 |

#### 工作区路径边界与外部访问确认

在 **`Ask` / `Accept Edits` / `Plan` 模式** 下，默认仅自动放行以下位置（均通过 `realpath` 解析防符号链接逃逸；`Bypass Permissions` 模式则无限制全量放行）：

- 当前工作区 `cwd`；
- 当前会话专属计划文件 `planFilePath`（`~/.pi/agent/plans/<sessionId>.md`）；
- 当前会话文件 `sessionFile`（仅限只读检查，写入仍需确认）；
- 通过环境变量 `PI_ACP_ALLOWED_DIRS` 或会话命令 `/add-dir` 显式授权的外部目录。

当文件工具（`read`/`grep`/`find`/`ls`/`write`/`edit`）或 `bash`/`powershell` 命令访问上述范围外的路径时，会复用原生 `requestPermission` 弹出确认卡，提供 `Allow once` / `Allow directory for session` / `No, reject`（点选 `Allow directory for session` 会将目标目录持久化到当前会话分支的 `acp-plan-mode` 状态中，后续同目录访问自动放行）。无交互 UI 时按 Fail-Closed 拦截。

#### 只读命令 4 层 Fail-Closed 判定（`checkPlanBashCommand()`）

`Plan` 模式下非只读命令直接拦截，`Ask` 与 `Accept Edits` 模式下工作区内非只读命令弹窗询问：

1. **禁止 shell 控制结构**：拦截空命令及 `;`、`&`、`&&`、`||`、进程替换 `<(` / `>(`、反引号、`$()` 与换行符。
2. **双模式引号感知重定向拦截**：同时按 POSIX（`\` 转义）与 PowerShell（`\` 为路径字面符）扫描未加引号的 `>`、`>>`（防止 `"C:\foo\" > out` 绕过，同时放行带引号检索如 `rg "=>" src`）。
3. **管道分段白名单**：同样按 POSIX + PowerShell 双规则拆分未加引号的 `|`，每段必须命中只读命令白名单（如 `cat`/`rg`/`fd`/`find`/`ls`/`sed -n`/无参 `env`/精确 `node -v` 与 `python -V`/Git 只读子命令与 `config --get*`/`branch` 只读参数/`remote` 无参、`-v`、`show`/PowerShell 只读 Cmdlet/`npm list` 等；已移除 `xargs` 与带参 `env`）。不在白名单内的命令一律按非只读处理。
4. **按命令作用域的危险参数检查**：仅在命中白名单的分段上检查对应命令的写/执行参数（如 `find -exec/-ok/-delete/-fprint*`、`fd -x/-X/--exec`、`rg --pre`、`sort -o/--output/--compress-program`、`awk` 的 `system()`/`getline`/`print >`/`print |`/`-i`、`sed -i/-f` 及脚本 `w`/`e`、`git --output/--ext-diff` 及 `branch`/`remote`/`config` 写参数、`npm audit fix`），避免对路径或搜索词（如 `.../code/my-pi-acp`、`rg "eval" src`）产生误拦。

#### 确定性双向同步与 `agent_before_settle` 兜底

- **适配器 ↔ 扩展双向同步**：`ModeBridge` 探测内置扩展命令 `mode:ask` / `mode:accept-edits` / `plan:on` / `plan:off`（并兼容仅 `/plan:on`+`/plan:off` 或旧版 `/plan` Toggle 扩展，以及旧配置别名 `bypass`）；支持通过 `session/set_config_option` 下行切换，以及通过 `extension_ui_request`（`method: "setStatus"`, `statusKey: "acp-mode"`）上行同步 UI。
- **并发与忙态防冲突**：在流式运行或 UI 弹窗打开期间切换模式会暂存为 `pendingMode` 并乐观展示在下拉框中，待 `agent_settled` 或弹窗关闭后自动补发命令。
- **分支持久化**：模式与专属 `planFilePath` 通过 `pi.appendEntry("acp-plan-mode", ...)` 记录在会话树中，重载会话或切换分支（`session_start`/`session_tree`，并保留 `session_switch` 兼容旧版 Pi）自动恢复状态。
- **`agent_before_settle` 兜底审批**：若模型在 `Plan` 模式下成功写入并保存了非空 `planFilePath`，或输出了中/英文结构化步骤文本却漏调 `exit_plan_mode`，会在重试与自动压缩结束后的 `agent_before_settle` 边界弹出审批卡（本轮已弹出过 `exit_plan_mode` 审批卡、用户取消/拒绝了 `ask_user_question`、或 `stopReason` 为 `aborted`/`error`/`length`/`toolUse` 时跳过）。批准后通过返回 `display: false` 的边界 `custom_message` 与 `continue: true` 确定性衔接执行。

---

### 2. Prompt Cache 零失效设计

相比常见的插件切换实现，本仓库专门消除了模式切换对模型前缀缓存的破坏：

- **工具集与系统提示词全程不变**：切换模式时**绝不调用 `pi.setActiveTools()`**，也不在运行中增删工具定义；`write`/`edit`、`ask_user_question`、`exit_plan_mode` 在启动时一次性静态注册，请求头部的 `tools` 与 `system` 全程字节级稳定，写权限统一由 `tool_call` 钩子在运行时按模式和路径拦截。
- **历史消息零删改**：不使用 `context` 事件删除历史上的 `[PLAN MODE ACTIVE]` 消息，保证历史对话前缀永远只增不改。
- **尾部只追加提醒（Append-only）**：
  - `Plan` 模式仅在 `before_agent_start` 返回 `display: false` 的定制消息追加到当前用户消息末尾：首轮发完整规划指令（含专属 `.md` 路径），后续轮改发精简提示（`sparse: true`），会话压缩（`session_compact`）后再发一次完整版。
  - 通过 `exit_plan_mode` 批准退出时由工具返回值本身宣告切换，不再额外插消息；仅在发过 Plan 提示后手动切出时，才在下一轮尾部追加一次性 `[PLAN MODE EXITED]`。
  - `Ask ↔ Accept Edits ↔ Bypass Permissions` 之间切换不注入任何额外提示词。

---

### 3. Zed 原生多题表单卡片（ACP Form Elicitation）

对齐 Claude Code（`claude-agent-acp`）在 Zed 中的提问交互方式：

- **能力探测**：在 `initialize` 阶段读取 `clientCapabilities.elicitation?.form`。
- **原生结构化表单**：`ask_user_question` 通过 `elicitation/create`（`conn.unstable_createElicitation`）一次性将 1–4 个问题合并为单张表单卡片发出：
  - 单选：`type: "string"` + `oneOf`（携带 `const` / `title` / `description`）
  - 多选：`multiSelect: true` 时映射为 `type: "array"` + `items.anyOf`（Zed 原生渲染复选框）
  - 自由输入：每题自动附带 `Other` 文本输入框，支持自定义回答或给已选项补充备注
- **静默降级**：当客户端不支持 `elicitation.form` 或返回 `-32601` 时，自动静默回退到逐题 `ctx.ui.select()` 权限卡片。
- `exit_plan_mode` 审批卡与 `Ask` 写前确认卡维持简洁的 `requestPermission` 选项卡片。

---

### 4. 默认关闭新会话启动横幅

- `getQuietStartup()` 在未显式配置时默认返回 `true`，`newSession()` 不再调用 `pi --version`、不做更新检查，也不再向新会话推送 `pi v...`、`Context`、`Skills`、`Prompts`、`Extensions` 等启动消息。
- 如需恢复原生启动横幅，可在 Pi 设置（`~/.pi/agent/settings.json` 或 `<project>/.pi/settings.json`）中显式设置 `"quietStartup": false`。

---

### 5. 双入口自动打包与内置挂载

- `tsup.config.ts` 同时打包 `dist/index.js` 与两个零外部依赖扩展 `dist/pi-extensions/acp-plan-mode.js`、`dist/pi-extensions/subagent.js`。
- `PiRpcProcess.spawn()` 自动通过 `resolveBuiltinPlanExtensionPath()` 与 `resolveBuiltinSubagentExtensionPath()` 解析并附加 `--extension <path>`（支持编译产物 `dist/` 与 `tsx` 开发测试环境直接运行）。

---

### 6. 内置 Subagent 支持（Zed 与终端 `pi` CLI 双端共用）

- **标准目录与免配置通用兜底**：在 `~/.pi/agent/agents/*.md`（用户级）与 `<cwd>/.pi/agents/*.md`（项目级，仅 `agentScope: "project" | "both"` 时加载，需确认或受信任项目）读取带 YAML frontmatter（`name` / `description` / `tools` / `model` / `thinking`）的 Agent 定义；同时内置免配置兜底 Agent **`general-purpose`**（省略 `agent` 时默认使用），无需事先创建 `.md` 文件即可直接调度。
- **三种执行模式与运行时覆盖**：支持单任务（`{ agent?, task }`）、并行任务（`{ tasks }`，最多 8 个任务、4 并发）与串行链（`{ chain }`，支持 `{previous}` 占位符）；支持在调用顶层或单个任务上直接覆盖 `model`、`thinking`（`off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`）、`tools` 与 `systemPrompt`（省略 `model`/`thinking` 时自动继承父会话设置）。
- **权限与执行模式继承**：通过 `pi.events`（`acp-plan-mode:query-policy`）实时读取父会话的执行模式（`plan` / `ask` / `acceptEdits` / `bypassPermissions`）与目录白名单（`PI_ACP_ALLOWED_DIRS` + `/add-dir`），自动向子进程注入 `--extension acp-plan-mode`、对应模式标志与 `PI_ACP_SUBAGENT=1`；`Plan` 模式下子 Agent 强制严格只读（禁止修改工作区及父会话计划文件，并屏蔽父会话 Plan 提醒与交互工具）。
- **ACP / Zed 展示优化**：`subagent` 工具在 Zed 中显示动态标题（如 `subagent: scout`、`subagent: parallel (2)`、`subagent: chain (3)`），流式推送当前子工具活动，并在结束时附加 turns / tokens / cost / model 汇总页脚。
- **终端 `pi` CLI 共用**：`package.json` 已声明 `"pi": { "extensions": ["./dist/pi-extensions/subagent.js"] }`，可通过 `pi install <repo-path>` 或在 `~/.pi/agent/settings.json` 中加载 `./dist/pi-extensions/subagent.js`；同一事件总线具备防重复注册保护，不会与 `pi-acp` 自动注入冲突。

---

## 二、新增命令、参数与环境变量

### 斜杠命令（未从 `/` 补全列表隐藏）

| 命令                                                           | 说明                                                            |
| -------------------------------------------------------------- | --------------------------------------------------------------- |
| `/mode:ask`                                                    | 幂等切换到 `Ask` 模式（无提示通知，供适配器/手动调用）          |
| `/mode:accept-edits`                                           | 幂等切换到 `Accept Edits` 模式（无提示通知，供适配器/手动调用） |
| `/plan:on`                                                     | 幂等切换到 `Plan` 模式                                          |
| `/plan:off`                                                    | 幂等切换到 `Bypass Permissions` 模式                            |
| `/plan [on \| off \| ask \| accept-edits \| bypass \| status]` | 手动切换或查看当前模式与计划文件路径                            |
| `/plan:status`                                                 | 查看当前执行模式状态与 Plan 文件路径                            |
| `/add-dir [path \| list \| remove <path> \| clear]`            | 管理当前会话允许免确认访问的外部目录                            |

### Pi CLI Flag & 环境变量

| 名称                                    | 说明                                                                                                     |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `--plan`                                | 直接运行 `pi --extension ...` 时默认进入 `Plan` 模式（Zed 请改用 `default_config_options.mode`）         |
| `--ask`                                 | 直接运行 `pi --extension ...` 时默认进入 `Ask` 模式（Zed 请改用 `default_config_options.mode`）          |
| `--accept-edits`                        | 直接运行 `pi --extension ...` 时默认进入 `Accept Edits` 模式（Zed 请改用 `default_config_options.mode`） |
| `PI_ACP_DISABLE_BUILTIN_PLAN_MODE=true` | 禁用适配器自动附加内置 `acp-plan-mode` 扩展                                                              |
| `PI_ACP_DISABLE_BUILTIN_SUBAGENT=true`  | 禁用适配器自动附加内置 `subagent` 扩展                                                                   |
| `PI_ACP_SUBAGENT_PI_COMMAND`            | 覆盖 `subagent` 扩展启动子 `pi` 进程的可执行命令（默认优先复用当前 pi CLI 或 `pi.cmd`/`pi`）             |
| `PI_ACP_PLANS_DIR`                      | 自定义 Plan `.md` 文件存放目录（默认 `PI_CODING_AGENT_DIR/plans` 或 `~/.pi/agent/plans`）                |
| `PI_ACP_ALLOWED_DIRS`                   | 额外放行的外部目录列表（按系统 `path.delimiter` 分隔，支持 `~` 与相对路径）                              |

---

## 三、相对上游的变更文件清单

### 源码与构建配置

| 文件                                 | 状态 | 职责说明                                                                                                                                                                                  |
| ------------------------------------ | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/pi-extensions/acp-plan-mode.ts` | 新增 | 零外部依赖内置扩展：三模式状态机、分支持久化、`.md` 计划文件门控、`ask_user_question`/`exit_plan_mode` 工具、`Ask` 串行审批、`before_agent_start` 只追加提醒与 `agent_before_settle` 兜底 |
| `src/pi-extensions/plan-utils.ts`    | 新增 | 纯逻辑工具函数：4 层双引号规则只读命令校验、计划路径规范化与匹配、中英文计划步骤提取、提示词构造                                                                                          |
| `src/acp/mode-bridge.ts`             | 新增 | ACP `Mode` 配置项构造、能力探测（`mode:ask` / `plan:on` / `plan:off` / `plan`）、忙态 `pendingMode` 队列与双向同步                                                                        |
| `src/acp/ask-form.ts`                | 新增 | `ask_user_question` 负载解析与 ACP Form Elicitation（`oneOf` / `anyOf` / `Other`）Schema 构造纯函数                                                                                       |
| `src/pi-rpc/builtin-extension.ts`    | 新增 | 解析内置 `acp-plan-mode` 扩展路径与禁用开关检查                                                                                                                                           |
| `src/pi-rpc/process.ts`              | 修改 | 启动 `pi` 自动加载内置扩展；新增 `sendExtensionCommand()`（仅等待命令响应，不挂起 `agent_end`）；导出 `stripAnsi`                                                                         |
| `src/acp/session.ts`                 | 修改 | 挂载 `ModeBridge`；`setStatus` 实时同步；忙态/弹窗期间延迟切换；`ask_user_question` 表单隧道对接 `unstable_createElicitation`                                                             |
| `src/acp/agent.ts`                   | 修改 | 探测 `clientCapabilities.elicitation.form`；注入 `mode` 配置项并路由 `session/set_config_option`；默认跳过启动横幅生成                                                                    |
| `src/acp/pi-settings.ts`             | 修改 | `getQuietStartup()` 未配置时默认返回 `true`                                                                                                                                               |
| `tsup.config.ts`                     | 修改 | 配置 `dist/index.js` 与 `dist/pi-extensions/acp-plan-mode.js` 双入口打包                                                                                                                  |
| `.gitignore`                         | 修改 | 忽略本地临时目录 `/tmp`                                                                                                                                                                   |

### 测试文件

| 文件                                              | 状态 | 说明                                                                       |
| ------------------------------------------------- | ---- | -------------------------------------------------------------------------- |
| `test/unit/acp-plan-mode-extension.test.ts`       | 新增 | 扩展三模式、工具、表单折叠、`Ask` 并发串行审批、缓存不变性与分支恢复单测   |
| `test/unit/ask-form.test.ts`                      | 新增 | `ask_user_question` 到 ACP Form Elicitation Schema 构造单测                |
| `test/unit/builtin-extension.test.ts`             | 新增 | 内置扩展路径解析与 `PI_ACP_DISABLE_BUILTIN_PLAN_MODE` 开关单测             |
| `test/unit/mode-bridge.test.ts`                   | 新增 | `ModeBridge` 三模式/双模式探测、幂等切换、`pendingMode` 延迟与状态解析单测 |
| `test/unit/plan-utils.test.ts`                    | 新增 | 只读命令判定、计划文件路径安全校验、提示词与中英文步骤提取单测             |
| `test/helpers/fakes.ts`                           | 修改 | Mock 补充 `unstable_createElicitation`、`commands` 与早期事件缓冲          |
| `test/unit/session-config-options.test.ts`        | 修改 | 补充三模式 `configOptions`、延迟应用与 `session/load` 恢复用例             |
| `test/component/session-events.test.ts`           | 修改 | 补充 `setStatus` 同步及 `elicitation/create` 表单桥接与 `-32601` 降级用例  |
| `test/unit/startup-info-env.test.ts`              | 修改 | 补充默认静默启动（无 `quietStartup` 配置时不输出横幅）验证用例             |
| `test/component/agent-dir-resources.test.ts`      | 修改 | 显式声明 `quietStartup: false` 以覆盖启动扩展列表输出                      |
| `test/unit/startup-info-project-packages.test.ts` | 修改 | 显式声明 `quietStartup: false` 以覆盖项目包列表输出                        |

---

## 四、本地构建与 Zed 接入

### 1. 安装、构建与验证

```powershell
npm install
npm run build
npm run typecheck
npm run lint
npm run test
```

构建后会在 `dist/` 生成：

- `dist/index.js`（ACP 主入口）
- `dist/pi-extensions/acp-plan-mode.js`（自动随主入口加载的内置扩展）

### 2. Zed `settings.json` 配置示例

在 Zed 的 `settings.json`（Windows 为 `%APPDATA%\Zed\settings.json`）中添加自定义 Agent Server：

```jsonc
{
  "agent_servers": {
    "my-pi-acp": {
      "type": "custom",
      "command": "node",
      "args": ["C:/Users/<你的用户名>/code/my-pi-acp/dist/index.js"],
      "env": {},
      "default_config_options": {
        "mode": "acceptEdits",
        "thought_level": "high"
      }
    }
  }
}
```

> 注：`"default_config_options.mode"` 支持 `"ask"`、`"acceptEdits"`、`"bypassPermissions"`、`"plan"`（兼容旧值 `"bypass"`）；若不配置则由适配器默认以 `"bypassPermissions"` 启动。
