'use strict';
// 回归测试：1.4.5 黑屏根因——宿主健康检查 /api/ping 不带 Origin/Referer，
// 被新的严格来源校验 403，导致 WaitForServer 超时、窗口关闭（表现为黑屏）。
// 本脚本用真实 server.js 验证：宿主进程凭 X-FQ-Token 可通过；浏览器无来源头 + Cookie 仍被拒。

const Module = require('module');
const http = require('http');
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'opentype.js') return {};
  return origLoad.apply(this, arguments);
};

const PORT = 19045;
const TOKEN = 'f4d2c9b8a7e6f5d4c3b2a1908f7e6d5c';
process.argv[2] = String(PORT);
process.env.FQ_TOKEN = TOKEN;
process.env.FQ_PICK_SECRET = 'test-pick-secret';
process.env.FQ_DATA_DIR = require('path').join(__dirname, '..', 'data-test');

require('../server/server.js');

function req(path, headers, method) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path, method: method || 'GET', headers: headers || {} }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    r.on('error', reject);
    r.end();
  });
}

const ORIGIN_OK = 'http://127.0.0.1:' + PORT;

setTimeout(async () => {
  const cases = [
    // 宿主进程场景：无来源头 + 正确 header token -> 必须 200（黑屏修复点）
    { name: '宿主 /api/ping（无来源头 + 正确 token）', headers: { 'X-FQ-Token': TOKEN }, want: 200 },
    // 浏览器场景：合法来源 + HttpOnly Cookie -> 200
    { name: '浏览器 /api/ping（合法 Referer + Cookie）', headers: { Referer: ORIGIN_OK + '/', Cookie: 'fq_token=' + TOKEN }, want: 200 },
    // 安全不回退：无 token 无来源 -> 403
    { name: '无 token 无来源头', headers: {}, want: 403 },
    // 安全不回退：只有 Cookie、没有来源头（DNS rebinding 防护） -> 403
    { name: '仅 Cookie 无来源头', headers: { Cookie: 'fq_token=' + TOKEN }, want: 403 },
    // 安全不回退：伪造来源 + 正确 header token 之外的组合
    { name: '伪造 Origin + Cookie', headers: { Origin: 'http://127.0.0.1:' + PORT + '.evil.com', Cookie: 'fq_token=' + TOKEN }, want: 403 },
    // 错误 token + 合法来源 -> 403
    { name: '错误 token + 合法来源', headers: { Referer: ORIGIN_OK + '/', 'X-FQ-Token': 'wrong' }, want: 403 },
  ];
  let pass = 0;
  for (const c of cases) {
    try {
      const r = await req('/api/ping', c.headers);
      const ok = r.status === c.want;
      console.log((ok ? 'PASS' : 'FAIL') + '  ' + c.name + ' -> ' + r.status);
      if (ok) pass++;
    } catch (e) {
      console.log('FAIL  ' + c.name + ' -> ' + e.message);
    }
  }
  console.log('\n' + pass + '/' + cases.length + ' passed');
  process.exit(pass === cases.length ? 0 : 1);
}, 800);
