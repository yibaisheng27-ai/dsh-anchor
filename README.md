# 集体记忆库 · dsh-anchor

给 [DeepSeek Harness](https://github.com/deepseek-ai) 的 agent 用的**跨会话长期记忆**，外加一层**执行护栏**。

名字取「锚」：记忆锚定事实，护栏锚定行为。

```
303 项测试 / 302 过 / 0 失败 / 1 跳过
11 个记忆工具 · 5 条护栏规则 · 10 个记忆分类 · 20 个可调参数
数据全在本机，一个 SQLite 文件
```

---

## 目录

- [它解决什么问题](#它解决什么问题)
- [工作原理](#工作原理)
- [优势](#优势)
- [缺点](#缺点)
- [功能清单](#功能清单)
- [使用场景示例](#使用场景示例)
- [适合谁 / 不适合谁](#适合谁--不适合谁)
- [安装](#安装)
- [配置](#配置)
- [数据管理与迁移](#数据管理与迁移)
- [常见问题](#常见问题)
- [开发](#开发)
- [局限](#局限)

---

## 它解决什么问题

### 问题一：每个新会话都从零开始

你昨天花了半小时跟 agent 讲清楚「这个项目的数据库在 D 盘、改之前必须先停应用、备份只留一份」——今天开新会话，它一条都不记得，你又得讲一遍。

### 问题二：粗暴的解法会越用越糟

很多人往上下文里塞一份 `MEMORY.md`。第一周很好用，第三个月它变成两千行：

- 每轮全量注入，吃几千到上万 token
- 其中大半和当前问题无关
- 没人删过时的内容，三个月前那条已经作废的路径还躺在里面
- 更糟的是**错的内容会一直跟着**——你纠正了它一次，但文件里那句错话还在，下次又被读进去

### 问题三：agent 说错了你查不到源头

它信誓旦旦说「上次确认过 X」，但你不知道这句话是从哪来的——是真实的约定，还是它自己编的。

这个插件针对的正是这三点：**按需取用、按价值留存、按任务调量、能查回原文**。

---

## 工作原理

### 数据分两层

| 表 | 存什么 | 生命周期 |
|---|---|---|
| `node` | 提炼过的结论：事实、约定、踩过的坑 | 按分类半衰期衰减，长期不用自动归档 |
| `event` | 原始对话事件（用户原话、助手回答、工具结果） | 默认 90 天 |
| `edge` | 条目之间的关联，用于图扩散召回 | 随节点 |
| `feedback` | 人工反馈（useful / wrong / outdated） | 长期 |
| `recall` | 每次注入了什么，用于统计与去重 | 随节点 |
| `node_vec` | 向量索引（可选，模型不在时为空） | 随节点 |

**关键设计**：条目和原文分开存。注入时用提炼版省 token，要核对时 `memory_expand` 能翻回原话。

每条 `node` 写入时记 `session#turn`，这就是回溯的锚点。

### 一次检索走完整条链路

```
查询
 ├─ 分词 → FTS5 词法匹配（bm25 排序，预取窗口 = limit × 3，至少 60 条）
 ├─ 可选：向量编码 → 语义近邻 → 与词法结果做 RRF 融合
 ├─ 图扩散：沿 edge 扩散 N 跳（默认 2 跳），带 PageRank 式衰减
 ├─ 计算查询覆盖率 coverage（查询词被这份文档覆盖了多少）
 ├─ 覆盖率过滤：cut = min(0.3, 最高覆盖率 × 0.4)，低于 cut 的整批剔除
 ├─ cross-encoder 精排（可选，只对前 30 条）
 ├─ MMR 去同义反复（lambda 0.75，避免五条同义句占满预算）
 └─ 分层预算：base 常备 / project 项目事实 / episode 过程，按比例分配
```

**为什么按覆盖率过滤而不是按分数**：实测同一个查询里，真正对口的条目覆盖率 0.97，噪声全在 0.13–0.26；而两者的**总分区间重叠**（0.38–0.45 都有）。分数分不开，覆盖率能分开。

### 一次注入的决定过程

不是每轮都注满。注入前先判档：

```
第 1 轮                        → LIGHT    2 条 / 约 267 字符 / 关图扩散 / 关 digest
≤9 轮 + 没用过工具 + 提示很短    → LIGHT
工具数 ≥ longFromTools(10)     → DEEP     12 条 / digest 每 6 轮 / consolidate 每 4 轮
≥6 轮 + 工具 ≥ 3               → DEEP
其余                           → STANDARD  8 条 / 3200 字符（等于关掉本功能的原行为）
```

细节：

- **只升不降**：一旦判 DEEP 就写死 `tierPinned`，不会回落。档位来回抖会反复改变注入文本、打断可复用的前缀缓存，比一直用长档更贵。
- **DEEP 必须有复杂度信号**：纯轮次不升档。早版本只看轮次，把「10 轮纯问答」误判成长任务，放宽预算后注入量反而净增 32%。
- **显式记忆词兜底**：提示里出现「之前 / 上次 / 记得 / 以前 / 继续 / 接着 / 按之前约定」时至少升到 STANDARD。短档不会把你明确要的历史漏掉。

### 记忆的生命周期

```
写入 ──→ provisional（试用）──注入满 3 次或被标 useful──→ active
                │                                            │
                │                          feedback(wrong) ──→ archived
                │                          feedback(outdated)─→ archived
                └──────────7~540 天未被使用（按分类）─────────→ archived
```

归档不是删除。原文还在，`memory_search --archived` 能查出来，标 `useful` 能复活。

**半衰期**：

| 分类 | 半衰期 | 理由 |
|---|---|---|
| `env` 环境 | 30 天 | 路径、版本号变得最快 |
| `tool` 工具 | 90 天 | 工具行为相对稳定 |
| `recipe` 配方 | 90 天 | 流程会随版本变 |
| `incident` 故障 | 180 天 | 教训值得留久一点 |
| `project` 项目 | 365 天 | 项目事实长期有效 |
| `knowledge` 知识 | 365 天 | 通用知识最稳 |
| `digest` 过程 | 7 天 | 轮次切片是整理原料，不是知识 |
| `preference` 偏好 | 永不过期 | 你的规矩不该自然消退 |
| `decision` 决策 | 永不过期 | 拍板的事长期有效 |

### 分类是怎么判的

判定顺序是硬编码的，从具体到抽象：

```
kind=policy        → preference
kind=tool          → tool
含工具类标签        → tool
kind=procedural    → recipe
含 workflow 标签   → recipe
episodic + session → digest         ← 「第 N 轮：…」这类切片
正文短且含路径特征  → env
episodic + project → incident
含「拍板/定为/一律/禁止/纪律」 → decision
含项目实体         → project
kind=semantic      → knowledge
其余               → note
```

**已知的边界问题**：这个顺序是启发式的，边界案例会分错。我自己的库里就有一条故障复盘被判成 `decision`，只因为正文里有「结论：」三个字。如果你发现分类系统性偏错，可以调 `lib/categories.js` 里的正则。

---

## 优势

**1. 不用手动整理。** 同分类近重复标题自动合并；长期不用按半衰期自动归档。手工维护的 `MEMORY.md` 只会越写越长，这个不会。

**2. 注入量随任务变。** 短问答 2 条 / 267 字符，长任务 12 条 / 3200 字符。不是每轮把整库塞进去。

**3. 检索抗噪声。** 按覆盖率过滤，实测：

```
查询「BOM 导致插件静默不加载 工具 unknown tool」
  过滤前 45 条候选 → 其中 4 条真相关，41 条靠「工具/插件/导致」这类泛词字面命中
  过滤后  1 条      → 就是那条真相关的（覆盖率 0.97）

查询「dsh-purge 补丁漂移 pattern 怎么修」    41 → 9 条
查询「用户偏好的备份纪律」                    38 → 6 条（#备份纪律 排第一）
```

没有误杀。

**4. 记错了能查回去。** 每条记 `session#turn`，`memory_expand` 翻回当时原话逐字核对。这是对「agent 一本正经说错话」最直接的应对——不是让它少说，是让说错了能被追到源头。

**5. 错的记忆会退出。** `memory_feedback(wrong)` 直接归档。旧实现只降权重不改状态，一条标错的记忆照样被注入 43 次，每轮复述一遍错话。

**6. 可选的增强，缺失自动降级。** 本地向量编码与 cross-encoder 精排都是可选的：

```
向量检索实测（62 条改写查询，真实 memory_search 路径）
  R@1   41.9% → 66.1%
  R@5   79.0% → 93.5%
  未召回 8.1% → 3.2%
  「与库无字面重叠」的提问 R@5  52.9% → 82.4%
  单次检索增加约 15 ms
```

模型不在、目录不存在、加载失败 → 静默退回纯词法，不影响主流程。

**7. 每个行为都能关。** 向量、精排、图扩散、确定性直查、认识态标签、预算信封、分档、增量注入、护栏的每一条规则——全部有独立开关，关掉后与改动前逐字节等价（有回归测试锁着）。

---

## 缺点

**要花 token。** 即使做了分档，长任务会话每轮仍注入约 3200 字符。本机实测：515 条记忆的库，一天注入约 9600 token，累计 17.6 万。觉得贵就把 `taskProfile.deep.recallMaxNodes` 调低，或干脆关掉 `recall.enabled` 只用手动 `memory_search`。

**它不会把聊天记录变成知识。** 存进去的是提炼过的结论。如果你写的是流水账，注入出来的就是流水账。质量取决于写入质量，这一层它帮不上。

**分类靠启发式。** 见上面「分类是怎么判的」。边界案例会分错，需要偶尔人工纠正。

**护栏只覆盖 shell。** `write` / `edit` 工具写文件不走护栏。Node 写文件本来不带 BOM 所以那类风险不存在，但「写坏 patch」「覆盖配置」这类它挡不住。

**护栏能被绕过。** 按正则匹配命令文本，拆成多行、或把命令写进脚本再执行，都绕得过去。它是防手滑的，不承担访问控制职责。

**它拦不住判断错误。** 「把抽样说成实测」「没验证就说全部通过」——这两件事在本次开发中真实发生过，护栏一条都没拦住。

**改源码要重启。** 配置改动走 HMR 热生效，但改 `lib/` 下的代码必须重启 Harness 才加载新模块。

**不跨实例同步。** 一个 agent 一个本地 SQLite 文件。多机共享得自己同步，没有云端，也没有冲突解决。

**体积不小。** 113 个文件 / 950 KB，34 个 lib 模块。相比一个 `MEMORY.md` 重得多，这是功能换来的。

---

## 功能清单

### 11 个工具

| 工具 | 用途 |
|---|---|
| `memory_search` | 检索记忆，返回带 id 的条目；可按分类、领域、作用域过滤 |
| `memory_remember` | 写入记忆，自动记来源指针与分类 |
| `memory_expand` | 展开条目对应的原文片段，核对有没有被转述走样 |
| `memory_timeline` | 按轮次回看聊过什么 |
| `memory_snapshot` | 把当前进度固化成一条快照 |
| `memory_feedback` | `useful` 强化 / `wrong` 归档 / `outdated` 归档 |
| `memory_forget` | 遗忘（默认软删除）；支持按 id、检索词或会话批量 |
| `memory_consolidate` | 整理：合并近义、归档低价值、清过期片段 |
| `memory_stats` | 规模、命中率、工具使用统计、当天开销 |
| `memory_import` | 从其它 AI 平台的会话记录导入原文 |
| `memory_panel` | 打开只读的可视化面板 |

### 检索

FTS5 词法 + PageRank 图扩散，可选本地 ONNX 向量与 cross-encoder 精排，MMR 去冗余，分层预算（base / project / episode），确定性直查（标题被明确提及时 O(1) 命中）。

### 遗忘

按类别半衰期衰减，长期不用自动归档，可被 `useful` 复活。归档不等于删除，原文一直在。

### 注入与分档

三档（LIGHT 2 / STANDARD 8 / DEEP 12）、增量注入（已推送过的条目行不重复占位，压缩后自动重发）、认识态标签（`|record` / `|hypothesis` 防止把推断当事实注入）、预算信封（超预算明确拒绝装入，不静默截断）。

### 自调参

20 个参数可由 `tuning.json` 微调，每个带硬区间与单次最大步长；**用户的显式配置永远优先于自动调参**：

```
recall.weights.text        [0.35, 0.8]    step 0.06
recall.weights.recency     [0.08, 0.25]   step 0.03
recall.mmrLambda           [0.6, 0.9]     step 0.05
recall.minScore            [0.04, 0.16]   step 0.01
dedupe.threshold           [0.74, 0.9]    step 0.02
taskProfile.longFromTools  [8, 60]        step 4
taskProfile.longFromTurn   [4, 20]        step 2
taskProfile.deep.recallMaxNodes [8, 24]   step 2
…（共 20 个）
```

### 执行护栏

| 规则 | 拦什么 | 为什么 |
|---|---|---|
| `blockBomWrite` | `Set-Content` / `Add-Content` / `Out-File` 加 `-Encoding utf8` | Windows PowerShell 5.1 会写 UTF-8 BOM，Node 读 `.json` 时 `JSON.parse` 直接失败，插件可能因此静默不加载 |
| `blockRedirectJson` | `> foo.json` / `.yml` | PS 5.1 的重定向默认 UTF-16LE |
| `blockHostResources` | 涉及宿主 `resources\app` 的复制/移动/删除 | 官方更新会冲掉目录，或让宿主启动失败 |
| `blockHeredoc` | `<<EOF` / `<<'PY'` | PowerShell 不支持 bash heredoc，整条命令语法报错 |
| `blockWildcardDelete` | 带 `*?` 的删除且目标不在已知工作区 | `Remove-Item $X\*` 里 `$X` 展开成空串时会删掉当前目录全部内容 |

设计取舍：

- **按命令文本判定，不按工具名**。不同 profile 里执行命令的工具可能由不同插件提供，写死名字会静默失效。
- **通配符按命令段归属**。`Remove-Item a.txt; node --test test/*.mjs` 里通配符属于后半段的 node，不判成危险删除。
- **每条拒绝都附正确写法**。只说「不行」等于把人卡在原地。
- **判定内部出错时放行**。护栏不能反过来挡住正常工作。

---

## 使用场景示例

### 场景一：跨会话接续

**周一**，你让 agent 修一个插件的 bug。它踩了两个坑：一是改 `package.json` 时用了 `Set-Content -Encoding utf8`，写进 BOM 导致整个插件静默消失；二是查错时发现 `tool-pwsh` 其实是 disabled 的。它把两条都写进记忆。

**周三**，新会话，你说「优化一下那个插件」。agent 先 `memory_search`，翻到这两条，直接避开——不用你再讲一遍。

### 场景二：长任务追踪

一个 40 轮的复杂改造。第 1 轮判 LIGHT（2 条注入），省 token；第 6 轮工具调用上去了，自动升 DEEP（12 条 + 每 6 轮写一次进度快照）。中途上下文被压缩，`memory_timeline` 能按轮次回看先前做了什么，不用你重新交代。

### 场景三：护栏拦下一次 BOM 写入

agent 想用 `Set-Content x.json -Value 1 -Encoding utf8` 写测试文件。护栏当场拒绝：

```
Error: [护栏] PowerShell 的 -Encoding utf8 在 Windows PowerShell 5.1 下会写入 UTF-8 BOM（EF BB BF），
Node 读 .json 时 JSON.parse 会失败，插件可能因此静默不加载、全部工具消失。改用以下任一写法：
  python -c "import io;p=r'X';t=io.open(p,encoding='utf-8').read();io.open(p,'w',encoding='utf-8',newline='\n').write(t)"
  [System.IO.File]::WriteAllText($p, $text, (New-Object System.Text.UTF8Encoding($false)))
  或 -Encoding utf8NoBOM（仅 PowerShell 6+ 支持）
```

它改用 `write` 工具，问题不会发生。护栏没让它「少做」，而是给了它正确的做法。

### 场景四：纠正一条记错的记忆

agent 说「dsh-purge 是个上下文精简工具」。你指出错了——它是破甲件。下次检索时它调 `memory_feedback(id, 'wrong')`，这条立刻归档，之后不再被注入。同时写一条新的、正确的记忆取代它。

---

## 适合谁 / 不适合谁

**适合**

- 长期用同一个 agent 做同一摊事，受够了「每次都要重新交代背景」
- 会话轮次多、工具调用密集（默认参数按中等强度调，工具密度高要抬 `longFromTools`）
- 在 Windows 上用 PowerShell 干活——那五条护栏基本是为这个环境写的
- 在意「agent 说错了能不能查到源头」

**不适合**

- 只需要单次会话内的临时上下文：直接放提示词更简单
- 需要多机 / 多人共享：这是本地库，没有同步机制
- 期待「自动变聪明」：它只负责存取，不负责提炼

---

## 安装

### 前提

- DeepSeek Harness（桌面版或 CLI 均可）
- Node ≥ 22.5（用 `node:sqlite` 的内置模块，不需要装 better-sqlite3）

### Windows

```powershell
# 在插件目录下执行
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1

# 有多个 profile 时指定
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Profile desktop

# 只看会做什么，不写文件
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -DryRun
```

### Linux / macOS

```bash
./install.sh
./install.sh --profile desktop
./install.sh --dry-run
```

### 安装器做了什么

1. 定位 `DSH_HOME`（`$DSH_HOME` 或 `~/.dsh`）与 profile
2. 在 `<profile>/node_modules/@local/` 下建链接
   - Windows 用 junction：**不需要管理员权限**，也不受开发者模式限制
   - Linux/macOS 用符号链接
3. 往 `<profile>/cordis.patch.yml` 顶部插入条目，写前备份

两步都需要 **重启 Harness** 才生效。

**必须用 `- insert:`**。profile patch 里裸的 `- id:` 是覆盖语义，只能修改「已经被某个 bundle 插入过」的行。新插件那样写会被静默丢弃——不报错，只是插件不出现，很难查。

### 验证安装

重启后：

- 插件页应出现「集体记忆库」
- 首次启动会在 `<DSH_HOME>/anchor/memory.db` 建库
- 让 agent 调一次 `memory_stats`，能看到条目数

---

## 配置

### 最小配置

`cordis.patch.yml` 里的默认配置只开了两个必须显式启用的项，其余全用代码默认值：

```yaml
- id: anchor
  name: 'dsh-anchor'
  config:
    enabled: true
    epistemicLabel:
      enabled: true
      layers: [base]
    budgetEnvelope:
      enabled: true
```

### 常用参数

```yaml
- id: anchor
  config:
    dbPath: '/your/path/memory.db'      # 留空则推导到 <DSH_HOME>/anchor/
    recall:
      enabled: true                     # false = 不自动注入，只用手动 memory_search
      maxNodes: 8                       # 每轮最多注入几条
      briefing: true                    # 新会话首轮给一份背景
    taskProfile:
      enabled: true
      longFromTools: 30                 # 工具多到多少算长任务（默认 10）
      longFromTurn: 8                   # 第几轮起算长任务（默认 6）
      deepMinTools: 6                   # 长档要求的最低工具数（默认 3）
    guard:
      enabled: true                     # 护栏总开关
      blockBomWrite: true
      blockRedirectJson: true
      blockHostResources: true
      blockHeredoc: true
      blockWildcardDelete: true
```

### 调参：什么现象调什么

| 现象 | 调什么 |
|---|---|
| 每轮都被判长任务，短档从没生效 | 抬高 `taskProfile.longFromTools`（工具密度大的环境，默认 10 太容易触发） |
| token 吃太多 | 降低 `taskProfile.deep.recallMaxNodes`，或关 `recall.digest` |
| 该想起来的没想起来 | 调高 `recall.maxNodes`、关掉 `taskProfile`（回到固定 8 条）、启用向量检索 |
| 检索结果里混着无关条目 | 降低 `recall.minScore` **不会**帮忙——噪声是按覆盖率过滤的，可调 `lib/tools.js` 里的 `MIN_COVERAGE` |
| 首轮背景太啰嗦 | 降低 `recall.briefingChars` 或 `briefingNodes` |
| 整理太频繁 / 太费 token | 提高 `consolidate.everyTurns`、降低 `consolidate.maxCallsPerDay` |

### 数据库位置

优先级：`config.dbPath` > 环境变量 `DSH_MEMORY_DB` > `<DSH_HOME 或 ~/.dsh>/anchor/memory.db`

---

## 数据管理与迁移

### 备份

整个库就是一个 SQLite 文件：

```powershell
Copy-Item "$env:USERPROFILE\.dsh\anchor\memory.db" ".\memory-backup-$(Get-Date -f yyyyMMdd).db"
```

有 WAL 的话，最好在 Harness 关闭时复制，或者同时复制 `memory.db-wal` / `memory.db-shm`。

### 迁移到新机器

1. 新机器装好插件并**启动一次**（生成目录结构）
2. 关掉 Harness
3. 把 `memory.db` 覆盖到 `<DSH_HOME>/anchor/`
4. 重启

原文层（`event` 表）一起带走，所以 `memory_expand` 也能用。

### 清空

```powershell
Remove-Item "$env:USERPROFILE\.dsh\anchor\memory.db"
```

下次启动重建。想留着原文层但清空结论，用 `memory_forget` 按会话或检索词批量处理。

### 数据安全

- **全在本地**，不联网、不上传
- 写入路径会做敏感信息脱敏（`redact`），但**不要用它存密码、密钥、一次性令牌**
- 向量编码与精排用本地 ONNX 模型，模型本身需要你自己准备（见 `config.vector.runtimeDir`）

---

## 常见问题

**Q：和 DSH 自带的 `session-search` 有什么区别？**

记忆库存的是**提炼过的结论**，用来让 agent 记住「该记住的事」；`session-search` 检索的是**原始会话文本**，用来翻「当时到底说了什么」。两者互补。记忆库的每条条目记了 `session#turn`，可以顺着指针跳到原文。

**Q：会不会把敏感信息记进去？**

写入路径有正则脱敏，但它不是安全边界。别主动让 agent 记住密码、密钥、令牌。库文件本身没有加密，是本机明文 SQLite。

**Q：为什么我的短档（LIGHT）从没生效过？**

默认 `longFromTools` 是 10。如果你的会话平均每轮 15–20 次工具调用，第 2 轮就触发 DEEP 了。把它抬到 30 左右，短档才会出现。

**Q：改了配置为什么不生效？**

配置走 HMR 热生效；**改 `lib/` 下的代码**必须重启 Harness。判断依据：`plugin_manager` 的 `set_plugin` 返回 `applied` 说明插件在跑，但模块是否重新加载要看改动类型。

**Q：条目越攒越多怎么办？**

它自己会归档——半衰期到了、长期没被用过就退出注入池。想主动清理调 `memory_consolidate`，或跑 `bin/migrate-scope.mjs` 批量调整作用域。

**Q：能同时给多个 agent 用吗？**

可以，但它们是**共享同一个库**。作用域（`global` / `project` / `session`）会隔离一部分，但同名条目的去重是全局的。没有多实例同步机制。

**Q：为什么某条记忆被判成了错误的分类？**

分类是启发式的（见「分类是怎么判的」）。用 `memory_remember` 时显式传 `category` 参数可以覆盖自动判定。

**Q：护栏能当安全边界用吗？**

不能。它按正则匹配命令文本，拆行、写进脚本、换个工具都能绕过。它防的是「手滑」，不是「恶意」。

---

## 开发

### 项目结构

```
index.js          入口：装配模块 + 生命周期 + 挂护栏
lib/
  contracts.js    纯常量契约（事件名、工具名、枚举、上限）
  config.js       配置归一化与默认值（纯计算，无 I/O）
  db.js           SQLite 数据层（node/event/edge/feedback/recall/vec）
  scoring.js      打分与遗忘数学（纯函数，可脱离 SQLite 单测）
  recall.js       检索链路
  hooks.js        宿主接入层（6 个事件钩子 + 提示词段 + 工具注册）
  tools.js        11 个工具的实现
  capture.js      自动捕获（轮次切片、工具失败、偏好提取）
  consolidate.js  整理合并
  categories.js   分类判定
  task-profile.js 长短任务分档（纯计算）
  tuning.js       自调参持久化与守卫
  guard.js        执行护栏（纯计算）
  importers/      其它平台会话导入
bin/
  check.mjs       只读自检
  mcp-server.mjs  MCP 服务
  migrate-scope.mjs 作用域迁移
  laya-audit.mjs  分类质量审计（可选，需要 Laya 服务）
test/             41 个测试文件，303 项
```

### 跑测试

```bash
node --test test/*.test.mjs
```

想让「与改动前快照等价」那项也跑起来，需要提供一份旧版插件：

```bash
export MEMORY_TASKPROFILE_BASELINE=/path/to/old/index.js
export MEMORY_BASELINE_DIR=/path/to/old/plugin
```

### 自检

```bash
node bin/check.mjs
```

只读，不创建或修改任何文件。检查：必需文件完整性、包清单可解析、模块可加载、契约与配置一致、数据库头校验、自调参文件格式。

---

## 局限

- **护栏拦不住判断错误**。它只能拦确定性的技术动作。真正的错误往往在判断层——把抽样当实测、没验证就下结论——那一层没有自动化的护栏，只能靠流程。
- **记忆质量取决于写入质量**。它不会主动帮你提炼。
- **没有多人协作**。这是给单个 agent 的私人记忆。
- **分类与打分都是启发式**。会有边界案例判错，接受这一点，或者自己去调。

---

## License

MIT
