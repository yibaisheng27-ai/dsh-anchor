/**
 * 日志工厂：文件轮转 + 宿主 logger 回退，任何异常都不能拖垮宿主。
 *
 * 参照 dsh-as-mcp-server/dsh/index.js 的「每个接入点独立 try/catch、异常不外抛」
 * 与 dsh-proactive/lib/index.js 的「可选服务缺失时降级告警但功能不挂」。
 * 抽成独立模块后日志策略可单测，也不再依赖 index.js 的闭包。
 */

import fs from 'node:fs';
import path from 'node:path';

import { LOG_DIR, LOG_FILE, LOG_ROTATE_BYTES, LOG_PREFIX } from './contracts.js';

export function makeLogger(ctx, cfg) {
  const dir = path.join(path.dirname(cfg.dbPath), LOG_DIR);
  let ready = false;
  return (message) => {
    const line = `${new Date().toISOString()} ${message}`;
    try {
      if (!ready) {
        fs.mkdirSync(dir, { recursive: true });
        ready = true;
      }
      const file = path.join(dir, LOG_FILE);
      try {
        if (fs.statSync(file).size > LOG_ROTATE_BYTES) {
          fs.rmSync(`${file}.1`, { force: true });
          fs.renameSync(file, `${file}.1`);
        }
      } catch {
        /* first write */
      }
      fs.appendFileSync(file, `${line}\n`);
    } catch {
      /* logging must never break the host */
    }
    try {
      const logger = ctx.logger;
      if (logger?.debug) logger.debug(`${LOG_PREFIX} ${message}`);
      else if (logger?.info) logger.info(`${LOG_PREFIX} ${message}`);
    } catch {
      /* ignore logger failures */
    }
  };
}
