# 长短任务分档（taskProfile）

按对话的复杂度自动调整记忆注入量。短问答省 token，长任务给足历史。

## 三档

| 档 | 触发条件 | 注入预算 |
|---|---|---|
| **LIGHT** | 第 1 轮，或 ≤`shortUntilTurn` 轮 + 没用过工具 + 提示短于 `shortPromptChars` | `light.recallMaxNodes` 条（默认 2）· 约 267 字符 · 关图扩散 · 关 digest · briefing 压到 400 |
| **STANDARD** | 其余情况 | 与不启用本功能时**逐字节等价**（默认 8 条 / 3200 字符） |
| **DEEP** | 工具数 ≥ `longFromTools`，或 ≥`longFromTurn` 轮且工具 ≥ `deepMinTools` | `deep.recallMaxNodes` 条（默认 12）· digest 每 6 轮 · consolidate 每 4 轮 |

**只升不降**：一旦判 DEEP 就写 `tierPinned` 固定在 state 里，不会回落。档位来回抖动会反复改变注入文本、打断可复用的前缀缓存，比一直用长档更贵。

**DEEP 必须有复杂度信号**：只看轮次会把「10 轮纯问答」误判成长任务，放宽预算后注入量反而净增 32%。所以纯轮次不升档，得真用过工具。

**显式记忆词兜底**：提示里出现「之前 / 上次 / 记得 / 以前 / 继续 / 接着 / 按之前约定」时，至少升到 STANDARD，短档不会把用户明确要的历史漏掉。DEEP 不会被拉低。

## 怎么按自己的工作模式调

门限对每个人的节奏差别很大：有人一轮调 20 次工具，有人整场对话不碰工具。默认值只对中等强度合适。

两条路，**用户的显式配置永远优先于自动调参**：

**一、直接写配置**（`cordis.patch.yml`，改动持久、升级保留）

```yaml
- id: anchor
  config:
    taskProfile:
      enabled: true
      longFromTools: 30      # 工具多到多少算长任务（默认 10）
      longFromTurn: 8        # 第几轮起算长任务（默认 6）
      deepMinTools: 6        # 长档要求的最低工具数（默认 3）
      shortUntilTurn: 6      # 短档最多持续到第几轮（默认 9）
      light:
        recallMaxNodes: 2
        briefingChars: 400
      deep:
        recallMaxNodes: 12
        digestEveryTurns: 6
```

**二、交给 agent 自调参**（`tuning.json`，与 `memory.db` 同目录）

`lib/tuning.js` 的白名单接受这些点路径，越界会被钳到区间内，用户 patch 写过的键不会被覆盖：

```
taskProfile.longFromTurn        [4, 20]   step 2
taskProfile.longFromTools       [8, 60]   step 4
taskProfile.deepMinTools        [1, 20]   step 2
taskProfile.shortUntilTurn      [3, 20]   step 2
taskProfile.shortPromptChars    [60, 400] step 40
taskProfile.light.recallMaxNodes  [1, 6]  step 1
taskProfile.light.recallMaxBytes  [400, 4000]
taskProfile.light.briefingChars   [200, 1200]
taskProfile.deep.recallMaxNodes   [8, 24] step 2
taskProfile.deep.recallMaxBytes   [2000, 12000]
taskProfile.deep.digestEveryTurns [3, 20] step 1
```

判断依据很简单：**看实际每轮工具调用数**。如果常态就到 15~20，默认的 `longFromTools: 10` 会让第 2 轮起恒为 DEEP、LIGHT 档失效，这时把它抬到 30 左右，常规对话才会留在 STANDARD。

## 关闭

`taskProfile.enabled: false` 或整段不写——此时 `effectiveConfig` 返回**同一个 cfg 对象**，所有下游调用与改动前逐字节等价，零副作用（有回归测试锁住）。

## 已知取舍

DEEP 一旦钉住，这个会话后续所有轮都按 12 条注入，包括后面那些本来很短的追问。这是为了稳定前缀缓存有意做的取舍；如果更在意 token，把 `deep.recallMaxNodes` 调低，或把 `longFromTools` 调高让 DEEP 更难得触发。
