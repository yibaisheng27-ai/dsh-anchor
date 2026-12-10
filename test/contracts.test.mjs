/**
 * 契约一致性：防止「契约层写了一份、实现里又复制一份」的漂移。
 *
 * 参照 dsh-session-superagent/test/update-semver.test.mjs（审计双份实现）
 * 与 dsh-mnemon/lib/contracts.js 的单点真源约定。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { name } from '../index.js';
import { buildTools } from '../lib/tools.js';
import { intIn } from '../lib/text.js';
import { TUNING_FILE } from '../lib/tuning.js';
import { normalizeConfig, CONFIG_DEFAULTS } from '../lib/config.js';
import {
  ACTIVITIES,
  ACTIVITY_VALUES,
  DEFAULT_SOURCE_KIND,
  ENUMS,
  EVENT_KINDS,
  HOST_EVENTS,
  PLUGIN_NAME,
  PROMPT_SECTION,
  SCHEMA_VERSION,
  SESSION_EVENTS,
  SOURCE_KIND,
  TIERS,
  TOOL_NAMES,
  TOOL_NAME_LIST,
  TUNING_FILE as CONTRACT_TUNING_FILE
} from '../lib/contracts.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

test('核心契约自洽：插件名、source kind、tuning 文件名、档位', () => {
  assert.equal(PLUGIN_NAME, 'anchor');
  assert.equal(name, PLUGIN_NAME);
  assert.equal(SOURCE_KIND, PLUGIN_NAME);
  assert.equal(CONTRACT_TUNING_FILE, TUNING_FILE);
  assert.equal(DEFAULT_SOURCE_KIND, EVENT_KINDS.USER);
  assert.deepEqual(Object.values(TIERS), ['LIGHT', 'STANDARD', 'DEEP']);
  assert.equal(SCHEMA_VERSION, '6');
});

test('工具名清单与 buildTools 实际返回顺序一致（11 个）', () => {
  const tools = buildTools({ mem: {}, cfg: normalizeConfig({}), logger() {} });
  assert.deepEqual(tools.map((tool) => tool.name), TOOL_NAME_LIST);
  assert.equal(TOOL_NAME_LIST.length, 11);
  assert.equal(TOOL_NAMES.SEARCH, 'memory_search');
  assert.equal(TOOL_NAMES.PANEL, 'memory_panel');
  assert.equal(TOOL_NAMES.IMPORT, 'memory_import');
  // 提示词只引用 5 个常用工具（其余由工具表暴露即可），逐一钉住避免改名漏改。
  assert.ok(PROMPT_SECTION.includes(TOOL_NAMES.SEARCH));
  assert.ok(PROMPT_SECTION.includes(TOOL_NAMES.REMEMBER));
  assert.ok(PROMPT_SECTION.includes(TOOL_NAMES.FEEDBACK));
  assert.ok(PROMPT_SECTION.includes(TOOL_NAMES.TIMELINE));
  assert.ok(PROMPT_SECTION.includes(TOOL_NAMES.SNAPSHOT));
});

test('源码里的活动类型字面量全部登记在契约层', () => {
  const sources = [
    'lib/db.js',
    'lib/tools.js',
    'lib/consolidate.js',
    'lib/hooks.js',
    'index.js'
  ];
  const used = new Set();
  for (const file of sources) {
    for (const match of read(file).matchAll(/addActivity\(\s*'([^']+)'/g)) used.add(match[1]);
  }
  assert.ok(used.size >= 10, '应当能扫描到若干字面量活动类型');
  for (const value of used) {
    assert.ok(ACTIVITY_VALUES.includes(value), `addActivity('${value}') 未登记在 ACTIVITIES`);
  }
  assert.equal(ACTIVITIES.SNAPSHOT, 'snapshot');
  assert.equal(ACTIVITIES.RECALL, 'recall');
  assert.equal(ACTIVITIES.TOOL_ERROR, 'tool-error');
  assert.equal(new Set(ACTIVITY_VALUES).size, ACTIVITY_VALUES.length, '活动类型不可重复登记');
});

test('宿主接入层不再复制裸事件名与裸活动名字符串', () => {
  const hooks = read('lib/hooks.js');
  assert.equal(/ctx\.on\(\s*'/.test(hooks), false, 'ctx.on 必须使用 HOST_EVENTS 常量');
  assert.equal(/addActivity\(\s*'/.test(hooks), false, 'hooks.js 必须使用 ACTIVITIES 常量');
  assert.ok(hooks.includes('HOST_EVENTS.SESSION_EVENT'));
  assert.ok(hooks.includes('SESSION_EVENTS.TURN_END'));
  assert.equal(Object.values(HOST_EVENTS).length, 5);
  assert.equal(Object.values(SESSION_EVENTS).length, 8);
});

test('重复实现已收敛：intIn 只在 text.js 定义一次且语义不变', () => {
  assert.equal(/function intIn\(/.test(read('lib/tools.js')), false);
  assert.equal(/function intIn\(/.test(read('lib/snapshot.js')), false);
  assert.equal((read('lib/text.js').match(/function intIn\(/g) ?? []).length, 1);
  assert.equal(intIn('abc', 1, 10, 6), 6);
  assert.equal(intIn(999, 1, 10, 6), 10);
  assert.equal(intIn(4.7, 1, 10, 6), 5);
});

test('枚举与默认值对象是冻结的单点真源', () => {
  assert.ok(Object.isFrozen(ENUMS));
  assert.ok(Object.isFrozen(HOST_EVENTS));
  assert.ok(Object.isFrozen(ACTIVITIES));
  assert.ok(Object.isFrozen(TOOL_NAMES));
  assert.ok(Object.isFrozen(CONFIG_DEFAULTS));
  assert.ok(Object.isFrozen(CONFIG_DEFAULTS.recall));
  assert.deepEqual(ENUMS.EPISODIC_MODES, ['smart', 'always', 'off']);
  assert.deepEqual(ENUMS.DIGEST_MODES, ['auto', 'always', 'compaction']);
});
