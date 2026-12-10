# 变更记录

## 0.11.0

**执行护栏并入。** 原先独立的护栏插件成为记忆库的一部分，在 `tools/pre-execute` 上判定，拦掉五类会静默破坏环境的命令写法：

- `-Encoding utf8` 写 BOM（Windows PowerShell 5.1 行为，会让 Node 读 JSON 直接失败）
- `> foo.json` 重定向（PS 5.1 默认 UTF-16LE）
- 改动宿主 `resources\app`
- PowerShell 里的 bash heredoc
- 工作区外的通配符删除

按命令文本判定而非工具名；按命令段判断通配符归属，避免把 `Remove-Item a.txt; node --test test/*.mjs` 误判为危险删除。拒绝理由一律附正确写法。规则可逐条关闭。

**发布版清理**：不内置任何具体机器的路径。`dbPath` 未配置时推导到 `<DSH_HOME 或 ~/.dsh>/anchor/memory.db`；向量运行时、精排缓存、Laya 目录同样改为主目录推导；各平台会话导入器的默认路径改用 `os.homedir()`。

**测试自足**：原先依赖本地基线快照的两项改为「有快照才跑」。设置 `MEMORY_TASKPROFILE_BASELINE` 与 `MEMORY_BASELINE_DIR` 即可启用逐字节等价比对。

## 此前版本（0.10.x）

- **0.10.9** 检索按查询覆盖率过滤噪声：`textScoreOf` 的单词命中保底从 0.55 降到 0.32，并增加自适应覆盖率下限。
- **0.10.8** `memory_remember` 写入时自动记录 `session#turn` 来源指针，条目可回溯到原话。
- **0.10.7** `memory_feedback(wrong)` 直接归档：错误记忆不再留在注入池里被反复复述。
- **0.10.6** 分类扩到 10 类；`use_count` 接通；注入打分封顶，拆掉「越注入越优先」的自我强化闭环。
- **0.10.5** 注入路径补上切片/快照过滤；噪声正则补漏。
- **0.10.4** 修空导入锁死、版本号、提示噪声、判定顺序、sizeMB 与 overwrite。
- **0.10.x 之前**：长短任务分档、增量注入、确定性直查、认识态标签、预算信封、语义检索与精排。
