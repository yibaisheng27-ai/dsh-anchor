/**
 * Laya 本地服务的按需生命周期管理。
 *
 * 设计目标：不常驻。用之前探活 → 没起就拉起 → 等就绪 → 调用方干活 → 用完关掉。
 * 如果服务本来就由用户手动开着（--external），则不接管、不关闭。
 *
 * 注意：这里**直接执行 venv 里的 laya-serve**，不再经过 `bash start-laya.sh`。
 * 原因：Windows 上从资源管理器/托盘启动的宿主进程，其 PATH 里通常没有 bash（Git 的
 * usr/bin 未必进系统 PATH），`spawn('bash')` 会以 ENOENT 触发子进程的 'error' 事件；
 * 该事件若无人监听，Node 会当成未捕获异常直接终止宿主进程——表现为「DSH 崩溃」。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const DEFAULT_HOME = path.join(os.homedir(), '.dsh', 'laya');
const DEFAULT_URL = 'http://127.0.0.1:8765';
const DEFAULT_PORT = 8765;

/** 可选的附加模型：注册名 → 模型目录名。目录不完整就不注册，避免服务启动失败。 */
const EXTRA_MODELS = Object.freeze([
  ['memory-category', 'laya-category-clean'],
  ['memory-gatekeeper', 'laya-gatekeeper'],
  ['memory-gatekeeper-v2', 'laya-gatekeeper-v2']
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function alive(url, timeoutMs = 800) {
  try {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller === null ? null : setTimeout(() => controller.abort(), timeoutMs);
    const response = await fetch(`${url}/docs`, {
      ...(controller === null ? {} : { signal: controller.signal })
    });
    if (timer !== null) clearTimeout(timer);
    return response.ok;
  } catch {
    return false;
  }
}

function isCompleteModel(dir) {
  return (
    fs.existsSync(path.join(dir, 'model.safetensors')) &&
    fs.existsSync(path.join(dir, 'questions.json')) &&
    fs.existsSync(path.join(dir, 'tokenizer'))
  );
}

function portOf(url, fallback = DEFAULT_PORT) {
  try {
    const parsed = Number(new URL(url).port);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
  } catch {
    return fallback;
  }
}

/**
 * 组装启动参数（与旧的 start-laya.sh 等价）。导出以便测试。
 * @returns {{command:string, args:string[], cwd:string, env:Record<string,string>}}
 */
export function buildLaunch({ home = DEFAULT_HOME, url = DEFAULT_URL } = {}) {
  const exeName = process.platform === 'win32' ? 'laya-serve.exe' : 'laya-serve';
  const extra = { english: path.join(home, 'models', 'laya') };
  for (const [name, dirName] of EXTRA_MODELS) {
    const dir = path.join(home, 'models', dirName);
    if (isCompleteModel(dir)) extra[name] = dir;
  }
  return {
    command: path.join(home, 'venv', 'Scripts', exeName),
    args: [],
    cwd: home,
    env: {
      ...process.env,
      HF_HUB_OFFLINE: '1',
      LAYA_HOST: '127.0.0.1',
      LAYA_PORT: String(portOf(url)),
      // 不预加载模型：闲置整理只跑几十条，懒加载 + 用完退出更省内存。
      LAYA_PRELOAD: '0',
      LAYA_DEFAULT_MODEL: 'english',
      LAYA_EXTRA_MODELS: JSON.stringify(extra)
    }
  };
}

/**
 * 确保服务可用。
 * @returns {{url:string, close:()=>Promise<void>, owned:boolean}}
 */
export async function ensureLaya({ url = DEFAULT_URL, startupTimeoutMs = 90000, home = DEFAULT_HOME } = {}) {
  if (await alive(url)) {
    return { url, owned: false, close: async () => {} };
  }

  const launch = buildLaunch({ home, url });
  if (!fs.existsSync(launch.command)) {
    throw new Error(`Laya 服务可执行文件不存在：${launch.command}`);
  }

  // 关键：必须监听 'error'。找不到可执行文件/无权限时，spawn 会在下一个 tick 抛出
  // 'error' 事件；无监听器 = 未捕获异常 = 宿主进程直接退出。
  let spawnError = null;
  let child;
  try {
    child = spawn(launch.command, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
  } catch (error) {
    throw new Error(`Laya 服务启动失败：${error?.message ?? String(error)}`);
  }
  child.on('error', (error) => {
    spawnError = error;
  });
  child.unref?.();

  const deadline = Date.now() + startupTimeoutMs;
  while (Date.now() < deadline) {
    if (spawnError !== null) throw new Error(`Laya 服务启动失败：${spawnError.message}`);
    if (await alive(url)) {
      return {
        url,
        owned: true,
        close: async () => {
          try {
            if (process.platform === 'win32') {
              spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
                .on('error', () => {});
            } else {
              process.kill(-child.pid, 'SIGTERM');
            }
          } catch {
            /* 进程可能已退出 */
          }
          await sleep(300);
        }
      };
    }
    if (child.exitCode !== null) throw new Error(`Laya 服务启动失败，退出码 ${child.exitCode}`);
    await sleep(500);
  }
  child.kill();
  throw new Error(`Laya 服务在 ${startupTimeoutMs}ms 内未就绪`);
}

export const LAYA_SERVICE_DEFAULTS = Object.freeze({
  home: DEFAULT_HOME,
  url: DEFAULT_URL,
  port: DEFAULT_PORT
});
