'use strict';

/**
 * Python 引擎桥：与 engine/bridge.py 通过 stdin/stdout 逐行 JSON 通信。
 * 负责设备注册、密钥协商、签名与正文解密（复用 fanqie_all.py）。
 */

const { spawn } = require('child_process');
const path = require('path');
const readline = require('readline');

class Engine {
  constructor(options) {
    this.python = options.python;
    this.bridge = options.bridge;
    this.dataDir = options.dataDir;
    this.onLog = options.onLog || (() => {});
    this.proc = null;
    this.rl = null;
    this.pending = new Map();
    this.seq = 0;
    this.dead = false;
    this.readyPromise = null;
  }

  start() {
    if (this.proc) return this.readyPromise;
    this.dead = false;
    const cwd = path.dirname(this.bridge);
    this.proc = spawn(this.python, [this.bridge, this.dataDir], {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: Object.assign({}, process.env, {
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        PYTHONUNBUFFERED: '1',
      }),
    });

    this.proc.on('error', (err) => {
      this.dead = true;
      this.onLog('[engine] spawn error: ' + err.message);
      this._rejectAll('引擎启动失败：' + err.message);
    });

    this.proc.on('exit', (code) => {
      this.dead = true;
      this.onLog('[engine] exited code=' + code);
      this._rejectAll('引擎进程退出');
      this.proc = null;
    });

    this.proc.stderr.on('data', (d) => this.onLog('[py] ' + d.toString().trim()));

    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on('line', (line) => this._onLine(line));

    this.readyPromise = new Promise((resolve) => {
      this._readyResolve = resolve;
      setTimeout(() => resolve(false), 30000);
    });
    return this.readyPromise;
  }

  _onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      this.onLog('[engine] bad line: ' + line.slice(0, 120));
      return;
    }
    if (msg.ready) {
      this.onLog('[engine] ready, devices=' + msg.devices);
      if (this._readyResolve) this._readyResolve(true);
      return;
    }
    const item = this.pending.get(msg.id);
    if (!item) return;
    this.pending.delete(msg.id);
    clearTimeout(item.timer);
    if (msg.ok) item.resolve(msg);
    else item.reject(new Error(msg.error || '引擎错误'));
  }

  _rejectAll(reason) {
    for (const [, item] of this.pending) {
      clearTimeout(item.timer);
      item.reject(new Error(reason));
    }
    this.pending.clear();
  }

  request(op, params, timeoutMs) {
    const timeout = timeoutMs || 150000;
    if (this.dead) return Promise.reject(new Error('引擎未运行'));
    this.start();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('引擎响应超时'));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(JSON.stringify({ id, op, ...params }) + '\n');
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  async chapter(bookId, itemId) {
    await this.readyPromise;
    return this.request('chapter', { bookId: String(bookId), itemId: String(itemId) });
  }

  stop() {
    try {
      if (this.proc) this.proc.kill();
    } catch (e) {
      /* ignore */
    }
  }
}

module.exports = { Engine };
