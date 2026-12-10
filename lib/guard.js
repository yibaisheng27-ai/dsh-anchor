/**
 * 执行护栏：在工具真正执行前，拦掉「会静默搞坏环境」的命令写法。
 *
 * 为什么放在记忆库里：这些坑是记忆库自己踩出来的——
 *  - `Set-Content -Encoding utf8` 在 Windows PowerShell 5.1 下写 UTF-8 BOM，
 *    Node 读 .json 直接 JSON.parse 失败，整个插件会静默不加载、工具全部消失，
 *    而语法检查和单元测试全绿；
 *  - `> foo.json` 重定向默认写 UTF-16LE；
 *  - 把解包副本铺回 `resources\app` 会让官方更新冲掉目录。
 *
 * 判定只做纯计算，由 index.js 挂到 `tools/pre-execute` 上。规则可由配置逐条关闭，
 * 判定本身抛错时一律放行——护栏不能反过来挡住正常工作。
 */

const WRITE_CMDLETS = /(?:^|[\s;|&(])(?:Set-Content|Add-Content|Out-File)\b/i;
const ENCODING_UTF8_BOM = /-Encoding\s+(?:utf8|utf-8)\b(?!\s*NoBOM)/i;
const DATA_FILE = /\.(?:json|ya?ml)\b/i;
/** 明确无害的纯文本扩展名：写 BOM 不致命，放行避免碍事。 */
const SAFE_ONLY = /\.(?:txt|log|ps1|psm1|csv)\b/i;
const REDIRECT_TO_DATA = /(?:^|[^2>])>\s*["']?[^\s"']*\.(?:json|ya?ml)\b/i;
const HOST_RESOURCES = /resources[\\/]+app\b/i;
const DESTRUCTIVE = /\b(?:robocopy|Copy-Item|Move-Item|Remove-Item|rm|del)\b/i;
/** bash 的 heredoc 起始标记，如 <<'PY' / <<EOF。PowerShell 不支持这个语法。 */
const HEREDOC = /<<-?\s*['"]?[A-Za-z_]\w*['"]?\s*$/m;
/** 删除类命令 + 通配符：这两者同时出现才危险（`Remove-Item $f -Force` 不算）。 */
const DELETE_CMD = /\b(?:Remove-Item|rm|del|rd|rmdir)\b/i;
const WILDCARD = /[*?]/;

const BOM_REASON =
  'PowerShell 的 -Encoding utf8 在 Windows PowerShell 5.1 下会写入 UTF-8 BOM（EF BB BF），' +
  'Node 读 .json 时 JSON.parse 会失败，插件可能因此静默不加载、全部工具消失。改用以下任一写法：\n' +
  '  python -c "import io;p=r\'X\';t=io.open(p,encoding=\'utf-8\').read();io.open(p,\'w\',encoding=\'utf-8\',newline=\'\n\').write(t)"\n' +
  '  [System.IO.File]::WriteAllText($p, $text, (New-Object System.Text.UTF8Encoding($false)))\n' +
  '  或 -Encoding utf8NoBOM（仅 PowerShell 6+ 支持）';

const REDIRECT_REASON =
  'PowerShell 5.1 的 > 重定向默认写 UTF-16LE（带 BOM），写出来的 .json/.yml 一定解析失败。' +
  '改用 Out-File -Encoding utf8NoBOM、[System.IO.File]::WriteAllText(...UTF8Encoding($false))，' +
  '或直接用 write 工具写文件（Node 侧无 BOM）。';

const HOST_REASON =
  '这个命令会改动宿主安装目录 resources\\app。那是「把解包副本铺回去」的动作：' +
  '会让官方更新冲掉整个目录，或让宿主启动失败。确实要替换宿主代码时，' +
  '先备份 app.asar、确认版本匹配，然后手动执行并重启。';

const HEREDOC_REASON =
  'PowerShell 不支持 bash 的 heredoc（<<EOF / <<\'PY\' 这类写法），整条命令会直接语法报错。' +
  '正确做法：先把脚本写到文件，再 node/python 执行那个文件。' +
  'PowerShell 的引号、换行、$ 展开规则和 bash 完全不同，在命令行里硬拼转义只会反复失败。';

const DELETE_REASON =
  '删除命令同时带通配符，且目标不在已知工作区内。通配符 + 变量拼接时，' +
  '一个写错的前缀就会删掉意料之外的目录（例如把路径变量展开成空串后，' +
  '`Remove-Item $X\\*` 会退化成删除当前目录下的全部内容）。' +
  '先回显解析后的绝对路径确认，或用 Test-Path 逐个核对。';

/**
 * 取命令文本。
 *
 * 不按工具名白名单判断——不同 profile 里执行命令的工具可能由不同插件提供，
 * 写死名字会静默失效。改为「参数里有 command/cmd 字段就当命令类工具」，
 * read / write / edit 这类没有该字段，自然跳过。
 */
export function commandOf(exec) {
  const args = exec?.arguments ?? exec?.args;
  if (args == null) return '';
  const text = typeof args === 'string' ? args : (args.command ?? args.cmd);
  return typeof text === 'string' ? text : '';
}

/** 返回拒绝理由字符串，或 null 表示放行。 */
export function inspect(command, config = {}) {
  if (typeof command !== 'string' || command.length === 0) return null;
  const on = (key, fallback = true) => (config[key] === undefined ? fallback : config[key] === true);

  if (on('blockBomWrite')) {
    if (WRITE_CMDLETS.test(command) && ENCODING_UTF8_BOM.test(command)) {
      // 只写 .txt/.log 这类纯文本时放行；其余一律拦——包括看不出扩展名的变量写法。
      if (SAFE_ONLY.test(command) && !DATA_FILE.test(command)) return null;
      return BOM_REASON;
    }
  }
  if (on('blockRedirectJson')) {
    if (!WRITE_CMDLETS.test(command) && REDIRECT_TO_DATA.test(command)) return REDIRECT_REASON;
  }
  if (on('blockHostResources')) {
    if (HOST_RESOURCES.test(command) && DESTRUCTIVE.test(command)) return HOST_REASON;
  }
  if (on('blockHeredoc')) {
    if (HEREDOC.test(command)) return HEREDOC_REASON;
  }
  if (on('blockWildcardDelete')) {
    // 按命令段判断：通配符必须和删除命令在同一段里才算危险。
    // 否则 `Remove-Item a.txt; node --test test/*.mjs` 会被误判。
    const risky = command
      .split(/[;\n&|]+/)
      .some((seg) => DELETE_CMD.test(seg) && WILDCARD.test(seg));
    if (risky) return DELETE_REASON;
  }
  return null;
}

/**
 * 供 index.js 在 tools/pre-execute 上调用：返回带统一前缀的拒绝理由，或 null。
 * 前缀 `[护栏]` 是给记忆库自己的失败捕获识别用的——被策略拦下不等于工具出错，
 * 不该落成「工具 X 失败」那种没有复用价值的记忆。
 */
export function checkExec(exec, config = {}) {
  try {
    if (config.enabled === false) return null;
    const reason = inspect(commandOf(exec), config);
    return reason === null ? null : `[护栏] ${reason}`;
  } catch {
    return null;
  }
}
