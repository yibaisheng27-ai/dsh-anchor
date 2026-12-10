<#
.SYNOPSIS
  安装「集体记忆库」到 DeepSeek Harness profile。

.DESCRIPTION
  做三件事，全部可重复执行（幂等）：
    1. 在 <profile>/node_modules/@local/ 下建立指向本目录的链接（Windows 用 junction，不需要管理员权限）
    2. 在 <profile>/cordis.patch.yml 顶部插入插件条目（用 - insert:，这是新增插件的唯一正确形式；
       裸的 - id: 只能修改「已被某个 bundle 插入过」的行，对新插件无效，会被静默丢弃）
    3. 打印下一步

  改 patch 前会自动备份到 cordis.patch.yml.bak-<时间戳>。

.PARAMETER Profile
  profile 名。省略时自动探测：只有一个 profile 就用它，多个则要求显式指定。

.PARAMETER DshHome
  DSH_HOME 目录。省略时依次取 $env:DSH_HOME、$HOME\.dsh。

.PARAMETER DryRun
  只打印将要做什么，不写任何文件。

.EXAMPLE
  .\install.ps1
  .\install.ps1 -Profile desktop
  .\install.ps1 -DryRun
#>
[CmdletBinding()]
param(
  [string]$Profile,
  [string]$DshHome,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$PluginName = 'dsh-anchor'
$EntryId = 'anchor'
$Source = $PSScriptRoot

function Write-Step($msg) { Write-Host "  $msg" }
function Write-Head($msg) { Write-Host "`n$msg" -ForegroundColor Cyan }

# ---- 1. 定位 DSH_HOME 与 profile ----
Write-Head '[1/3] 定位 DSH 安装'

if (-not $DshHome) {
  $DshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }
}
if (-not (Test-Path $DshHome)) {
  throw "找不到 DSH_HOME：$DshHome`n如果 DSH 装在别处，用 -DshHome 指定。"
}
Write-Step "DSH_HOME = $DshHome"

$profilesRoot = Join-Path $DshHome 'profiles'
if (-not (Test-Path $profilesRoot)) {
  throw "找不到 profiles 目录：$profilesRoot`n先启动一次 DSH 让它生成默认 profile。"
}

if (-not $Profile) {
  $found = @(Get-ChildItem $profilesRoot -Directory | Select-Object -ExpandProperty Name)
  if ($found.Count -eq 0) { throw "profiles 目录是空的，先启动一次 DSH。" }
  if ($found.Count -gt 1) {
    throw "检测到多个 profile：$($found -join ', ')。用 -Profile 指定其中一个。"
  }
  $Profile = $found[0]
  Write-Step "自动选中唯一的 profile：$Profile"
}

$profileDir = Join-Path $profilesRoot $Profile
$patchPath = Join-Path $profileDir 'cordis.patch.yml'
if (-not (Test-Path $patchPath)) {
  throw "找不到 $patchPath`n这个 profile 还没被 DSH 初始化过。"
}
Write-Step "profile = $Profile"

# ---- 2. 建立模块链接 ----
Write-Head '[2/3] 建立模块链接'

$nodeModules = Join-Path $profileDir 'node_modules'
$scopeDir = Join-Path $nodeModules '@local'
$linkPath = Join-Path $scopeDir 'dsh-anchor'

if ($DryRun) {
  Write-Step "[dry-run] 将建立链接：$linkPath -> $Source"
} else {
  if (-not (Test-Path $nodeModules)) { New-Item -ItemType Directory -Path $nodeModules -Force | Out-Null }
  if (-not (Test-Path $scopeDir)) { New-Item -ItemType Directory -Path $scopeDir -Force | Out-Null }

  if (Test-Path $linkPath) {
    $existing = Get-Item $linkPath -Force
    if ($existing.LinkType -eq 'Junction' -or $existing.LinkType -eq 'SymbolicLink') {
      # 指向别处就重建
      if ($existing.Target -ne $Source) {
        Write-Step "已有链接指向 $($existing.Target)，重建为当前目录"
        if (-not $DryRun) { Remove-Item $linkPath -Force -Recurse }
      } else {
        Write-Step '链接已存在且指向正确，跳过'
      }
    } else {
      throw "$linkPath 已存在且不是链接（可能是旧的复制安装）。先手动移走它再重试。"
    }
  }

  if (-not (Test-Path $linkPath)) {
    # Windows 用 junction：不需要管理员权限，也不受开发者模式限制
    New-Item -ItemType Junction -Path $linkPath -Target $Source | Out-Null
    Write-Step "已建立 junction：$linkPath"
  }
}

# ---- 3. 写入 patch ----
Write-Head '[3/3] 写入 cordis.patch.yml'

# 用 UTF-8 无 BOM 读写：带 BOM 的 patch 会让 YAML 解析失败，整个 profile 加载异常
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$raw = [System.IO.File]::ReadAllBytes($patchPath)
if ($raw.Length -ge 3 -and $raw[0] -eq 0xEF -and $raw[1] -eq 0xBB -and $raw[2] -eq 0xBF) {
  Write-Step '警告：现有 patch 带 UTF-8 BOM，本次写入会顺带去掉它'
}
$text = $utf8NoBom.GetString($raw)
if ($text.Length -ge 1 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }

$hasInsert = $text -match "(?m)^\s*-\s*id:\s*$([regex]::Escape($EntryId))\s*$"
if ($hasInsert) {
  Write-Step "patch 里已有 $EntryId 条目，跳过（重复插入会产生重复 Entry）"
} else {
  $block = @"
# 集体记忆库（https://github.com/<your-name>/dsh-anchor）
# 用 - insert: 新增条目。裸的 - id: 是覆盖语义，只能改已被 bundle 插入过的行。
- insert:
    - id: $EntryId
      name: '$PluginName'
      config:
        enabled: true
        epistemicLabel:
          enabled: true
          layers: [base]
        budgetEnvelope:
          enabled: true

"@
  if ($DryRun) {
    Write-Step '[dry-run] 将在 patch 顶部插入上述条目'
  } else {
    $backup = "$patchPath.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
    Copy-Item $patchPath $backup -Force
    Write-Step "已备份：$(Split-Path $backup -Leaf)"
    [System.IO.File]::WriteAllText($patchPath, $block + $text, $utf8NoBom)
    Write-Step '已写入 patch'
  }
}

# ---- 完成 ----
Write-Head '完成'
Write-Host @"
        下一步必须重启 DeepSeek Harness 才生效。重启后：

          · 插件页会多出「集体记忆库」
          · 首次启动会在 <DSH_HOME>\anchor\memory.db 建库
          · 常用工具：memory_search / memory_remember / memory_expand

        想看数据落在哪、或指定路径，在 patch 的 config 里加：
          dbPath: 'C:\your\path\memory.db'
"@ -ForegroundColor Gray
