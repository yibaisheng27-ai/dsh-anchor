# 集体记忆库 · 功能说明

给 agent 用的跨会话长期记忆，外加一层执行护栏。

## 一、记忆

### 数据分层

| 层 | 存什么 | 保留 |
|---|---|---|
| `node` | 提炼过的结论：事实、约定、踩过的坑 | 按类别半衰期衰减，长期不用自动归档 |
| `event` | 原始对话事件 | 默认 90 天，可配 |
| `edge` | 条目之间的关联，用于图扩散召回 | 随节点 |
| `feedback` | 对条目的人工反馈 | 长期 |

条目写入时记 `session#turn` 来源指针，`memory_expand` 可以据此翻回当时的原话。没有指针的条目也能按会话与轮次手动追溯。

### 检索

FTS5 词法 + PageRank 图扩散混合打分，可选本地 ONNX 向量编码与 cross-encoder 精排。命中后：

1. **覆盖率过滤**：只命中一个通用词（如「工具」「插件」）的条目会被剔除。实测噪声的查询覆盖率在 0.13–0.26，真正对口的在 0.56–0.97，而两者的总分区间重叠，所以用覆盖率而不是总分当判据。
2. **MMR 去冗余**：避免五条同义反复占满预算。
3. **分层预算**：base（长期约定）/ project（项目事实）/ episode（过程）按比例分配。

### 注入

- **长短任务分档**：见 `task-profile.md`。短问答 2 条，长任务 12 条。
- **增量注入**：同一会话里已推送过的条目行不重复占上下文，压缩或快照后自动重发完整内容。
- **认识态标签**：L1 常备层打 `|record` / `|hypothesis`，防止把推断当事实注入。
- **预算信封**：固定开销超过预算时明确拒绝装入，不静默截断后报成功。

### 工具

| 工具 | 用途 |
|---|---|
| `memory_search` | 检索记忆，返回带 id 的条目 |
| `memory_remember` | 写入记忆，自动记来源指针 |
| `memory_expand` | 展开条目对应的原文片段 |
| `memory_timeline` | 按轮次回看聊过什么 |
| `memory_snapshot` | 把当前进度固化成一条快照 |
| `memory_feedback` | 反馈：useful 强化、wrong 直接归档、outdated 归档 |
| `memory_forget` | 遗忘（默认软删除） |
| `memory_consolidate` | 整理：合并近义、归档低价值、清过期片段 |
| `memory_stats` | 规模、命中、开销 |
| `memory_import` | 从其它 AI 平台的会话记录导入原文 |
| `memory_panel` | 打开只读的可视化面板 |

## 二、执行护栏

在工具执行**前**拦下会静默破坏环境的写法。这类错误的共性是当时不报错，症状要等下次启动才显现，而且离原因很远。

| 规则 | 拦什么 | 为什么 |
|---|---|---|
| `blockBomWrite` | `Set-Content` / `Add-Content` / `Out-File` 加 `-Encoding utf8` | Windows PowerShell 5.1 会写 UTF-8 BOM，Node 读 `.json` 时 `JSON.parse` 直接失败，插件可能因此静默不加载 |
| `blockRedirectJson` | `> foo.json` / `.yml` | PS 5.1 的 `>` 默认写 UTF-16LE |
| `blockHostResources` | 涉及宿主 `resources\app` 的复制/移动/删除 | 会让官方更新冲掉目录，或让宿主启动失败 |
| `blockHeredoc` | `<<EOF` / `<<'PY'` | PowerShell 不支持 bash heredoc，整条命令语法报错 |
| `blockWildcardDelete` | 带 `*?` 的删除且目标不在已知工作区 | `Remove-Item $X\*` 里 `$X` 展开成空串时会删掉当前目录全部内容 |

设计取舍：

- **按命令文本判定，不按工具名**。不同 profile 里执行命令的工具可能由不同插件提供，写死名字会静默失效。
- **通配符按命令段归属**。`Remove-Item a.txt; node --test test/*.mjs` 里通配符属于后半段的 node，不该判成危险删除。
- **拒绝必须给替代写法**。只说「不行」等于把人卡在原地。
- **判定抛错时放行**。护栏不能反过来挡住正常工作。

## 三、配置

```yaml
- id: anchor
  name: 'dsh-anchor'
  config:
    dbPath: /path/to/memory.db        # 留空则推导到 <DSH_HOME 或 ~/.dsh>/anchor/
    guard:
      enabled: true                    # 护栏总开关
      blockBomWrite: true
      blockRedirectJson: true
      blockHostResources: true
      blockHeredoc: true
      blockWildcardDelete: true
    taskProfile:
      enabled: true
```

完整配置项见 `cordis.patch.yml` 的注释与 `lib/config.js` 的默认值。

## 四、局限

- 护栏只能拦确定性的技术动作，判断错误（把抽样说成实测、没验证就断言）拦不住。
- 护栏按正则匹配命令文本，拆行或放进脚本能绕过。它是防手滑的，不是防绕过的。
- 记忆的价值取决于写入质量：写进去的是提炼结论，不是聊天记录。
