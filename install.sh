#!/usr/bin/env bash
# 安装「集体记忆库」到 DeepSeek Harness profile。
#
# 做三件事，可重复执行：
#   1. 在 <profile>/node_modules/@local/ 下建立指向本目录的符号链接
#   2. 在 <profile>/cordis.patch.yml 顶部插入插件条目（用 - insert:，
#      这是新增插件的唯一正确形式；裸的 - id: 只能修改已被 bundle 插入过的行）
#   3. 打印下一步
#
# 用法：
#   ./install.sh                      # 自动探测 profile
#   ./install.sh --profile desktop
#   ./install.sh --dsh-home ~/.dsh
#   ./install.sh --dry-run
set -euo pipefail

PLUGIN_NAME='dsh-anchor'
ENTRY_ID='anchor'
SOURCE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

PROFILE=''
DSH_HOME_DIR=''
DRY_RUN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile)   PROFILE="${2:-}"; shift 2 ;;
    --dsh-home)  DSH_HOME_DIR="${2:-}"; shift 2 ;;
    --dry-run)   DRY_RUN=1; shift ;;
    -h|--help)   sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 1 ;;
  esac
done

head() { printf '\n\033[36m%s\033[0m\n' "$1"; }
step() { printf '  %s\n' "$1"; }

# ---- 1. 定位 ----
head '[1/3] 定位 DSH 安装'

if [[ -z "$DSH_HOME_DIR" ]]; then
  DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
fi
[[ -d "$DSH_HOME_DIR" ]] || { echo "找不到 DSH_HOME：$DSH_HOME_DIR" >&2; exit 1; }
step "DSH_HOME = $DSH_HOME_DIR"

PROFILES_ROOT="$DSH_HOME_DIR/profiles"
[[ -d "$PROFILES_ROOT" ]] || { echo "找不到 profiles 目录，先启动一次 DSH。" >&2; exit 1; }

if [[ -z "$PROFILE" ]]; then
  mapfile -t FOUND < <(find "$PROFILES_ROOT" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' 2>/dev/null || true)
  [[ ${#FOUND[@]} -gt 0 ]] || { echo "profiles 目录是空的，先启动一次 DSH。" >&2; exit 1; }
  if [[ ${#FOUND[@]} -gt 1 ]]; then
    echo "检测到多个 profile：${FOUND[*]}。用 --profile 指定。" >&2
    exit 1
  fi
  PROFILE="${FOUND[0]}"
  step "自动选中唯一的 profile：$PROFILE"
fi

PROFILE_DIR="$PROFILES_ROOT/$PROFILE"
PATCH="$PROFILE_DIR/cordis.patch.yml"
[[ -f "$PATCH" ]] || { echo "找不到 $PATCH，这个 profile 还没被 DSH 初始化过。" >&2; exit 1; }
step "profile = $PROFILE"

# ---- 2. 链接 ----
head '[2/3] 建立模块链接'

LINK="$PROFILE_DIR/node_modules/dsh-anchor"

if [[ $DRY_RUN -eq 1 ]]; then
  step "[dry-run] 将建立链接：$LINK -> $SOURCE"
else
  mkdir -p "$(dirname "$LINK")"
  if [[ -L "$LINK" ]]; then
    target="$(readlink -f "$LINK" || true)"
    if [[ "$target" == "$SOURCE" ]]; then
      step '链接已存在且指向正确，跳过'
    else
      step "已有链接指向 $target，重建"
      rm -f "$LINK"
    fi
  elif [[ -e "$LINK" ]]; then
    echo "$LINK 已存在且不是链接（可能是旧的复制安装）。先移走它再重试。" >&2
    exit 1
  fi
  if [[ ! -e "$LINK" ]]; then
    ln -s "$SOURCE" "$LINK"
    step "已建立链接：$LINK"
  fi
fi

# ---- 3. patch ----
head '[3/3] 写入 cordis.patch.yml'

if grep -qE "^[[:space:]]*-[[:space:]]*id:[[:space:]]*${ENTRY_ID}[[:space:]]*$" "$PATCH"; then
  step "patch 里已有 $ENTRY_ID 条目，跳过"
else
  if [[ $DRY_RUN -eq 1 ]]; then
    step '[dry-run] 将在 patch 顶部插入插件条目'
  else
    BACKUP="$PATCH.bak-$(date +%Y%m%d-%H%M%S)"
    cp "$PATCH" "$BACKUP"
    step "已备份：$(basename "$BACKUP")"

    BLOCK="$(mktemp)"
    cat > "$BLOCK" <<YAML
# 集体记忆库（https://github.com/<your-name>/dsh-anchor）
# 用 - insert: 新增条目。裸的 - id: 是覆盖语义，只能改已被 bundle 插入过的行。
- insert:
    - id: ${ENTRY_ID}
      name: '${PLUGIN_NAME}'
      config:
        enabled: true
        epistemicLabel:
          enabled: true
          layers: [base]
        budgetEnvelope:
          enabled: true

YAML
    cat "$BLOCK" "$PATCH" > "$PATCH.tmp"
    mv "$PATCH.tmp" "$PATCH"
    rm -f "$BLOCK"
    step '已写入 patch'
  fi
fi

# ---- 完成 ----
head '完成'
cat <<'TEXT'
        下一步必须重启 DeepSeek Harness 才生效。重启后：

          · 插件页会多出「集体记忆库」
          · 首次启动会在 <DSH_HOME>/anchor/memory.db 建库
          · 常用工具：memory_search / memory_remember / memory_expand

        想指定数据库位置，在 patch 的 config 里加：
          dbPath: '/your/path/memory.db'
TEXT
