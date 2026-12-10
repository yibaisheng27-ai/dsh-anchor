/** 按需服务生命周期测试：探活复用、自己拉起、用完关闭。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { buildLaunch, ensureLaya } from '../lib/laya-service.js';

function docsServer() {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

function tmpHome(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'laya-home-'));
  for (const [rel, kind] of Object.entries(files ?? {})) {
    const target = path.join(root, rel);
    if (kind === 'dir') {
      fs.mkdirSync(target, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, '');
    }
  }
  return root;
}

test('已有外部服务时直接复用，不接管也不关闭', async () => {
  const { server, url } = await docsServer();
  try {
    const service = await ensureLaya({ url, startupTimeoutMs: 1000 });
    assert.equal(service.owned, false);
    assert.equal(service.url, url);
    await service.close();
    // close 不应关掉外部服务
    const response = await fetch(`${url}/docs`);
    assert.equal(response.ok, true);
  } finally {
    server.close();
  }
});

test('启动参数直接指向 venv 里的 laya-serve，不经过 bash', () => {
  const home = tmpHome({
    'models/laya/model.safetensors': 'file',
    'models/laya-category-clean/model.safetensors': 'file',
    'models/laya-category-clean/questions.json': 'file',
    'models/laya-category-clean/tokenizer': 'dir',
    // laya-gatekeeper 故意缺 questions.json：不完整就不注册
    'models/laya-gatekeeper/model.safetensors': 'file'
  });
  const launch = buildLaunch({ home, url: 'http://127.0.0.1:8799' });

  assert.equal(path.basename(launch.command), process.platform === 'win32' ? 'laya-serve.exe' : 'laya-serve');
  assert.ok(launch.command.includes(path.join('venv', 'Scripts')), launch.command);
  assert.equal(launch.args.length, 0, '不应再传脚本参数');
  assert.equal(launch.cwd, home);
  assert.equal(launch.env.LAYA_PORT, '8799');
  assert.equal(launch.env.LAYA_PRELOAD, '0');
  assert.equal(launch.env.HF_HUB_OFFLINE, '1');
  assert.equal(launch.env.LAYA_DEFAULT_MODEL, 'english');

  const extras = JSON.parse(launch.env.LAYA_EXTRA_MODELS);
  assert.deepEqual(Object.keys(extras).sort(), ['english', 'memory-category']);
});

test('venv 里没有 laya-serve 时明确报错，不静默降级', async () => {
  const home = tmpHome({ 'models/laya/model.safetensors': 'file' });
  // 端口 1 一定没有服务，确保走拉起分支。
  await assert.rejects(
    () => ensureLaya({ url: 'http://127.0.0.1:1', home, startupTimeoutMs: 500 }),
    (error) => error instanceof Error && /可执行文件不存在/.test(error.message)
  );
});

test('子进程无法执行时抛出可捕获错误，不产生未捕获异常（回归：宿主被 ENOENT 杀掉）', async () => {
  // 让 laya-serve.exe 是个目录：existsSync 通过，但 spawn 必然失败（EACCES/ENOENT）。
  const home = tmpHome({ 'venv/Scripts/laya-serve.exe': 'dir', 'models/laya/model.safetensors': 'file' });
  await assert.rejects(
    () => ensureLaya({ url: 'http://127.0.0.1:1', home, startupTimeoutMs: 5000 }),
    (error) => error instanceof Error && /启动失败/.test(error.message)
  );
  // 能走到这里就说明进程没有被 'error' 事件打挂。
  assert.ok(true);
});
