'use strict';
/* 在线语音：优先 Edge TTS（微软神经网络语音），失败回退百度 TTS */

const https = require('https');
const edge = require('./tts-edge');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function fetchChunk(text, spd) {
  return new Promise((resolve, reject) => {
    const url = 'https://fanyi.baidu.com/gettts?lan=zh&text=' + encodeURIComponent(text) + '&spd=' + spd + '&source=web';
    const req = https.get(url, { headers: { 'User-Agent': UA, Referer: 'https://fanyi.baidu.com/' }, timeout: 20000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('TTS HTTP ' + res.statusCode)); }
      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('end', () => resolve(Buffer.concat(parts)));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('TTS 超时')); });
  });
}

function splitText(text, limit) {
  const clean = String(text || '').replace(/[\r\n]+/g, ' ').trim();
  const out = [];
  let cur = '';
  const pieces = clean.split(/(?<=[。！？!?；;，,、…])/);
  for (const p of pieces) {
    if ((cur + p).length > limit) {
      if (cur) out.push(cur);
      cur = p.length > limit ? p.slice(0, limit) : p;
    } else {
      cur += p;
    }
  }
  if (cur) out.push(cur);
  return out.filter(Boolean);
}

async function baidu(text, rate) {
  const spd = Math.min(7, Math.max(2, Math.round(5 * (rate || 1))));
  const parts = [];
  for (const c of splitText(text, 90)) {
    let buf = await fetchChunk(c, spd);
    if (!buf || buf.length < 800) {
      // 语速参数不被接受时会返回空包，退回默认语速再试
      buf = await fetchChunk(c, 5);
    }
    if (!buf || buf.length < 200) throw new Error('TTS 返回空音频');
    parts.push(buf);
  }
  return Buffer.concat(parts);
}

let edgeCooldownUntil = 0;

async function synthesize(text, rate) {
  // Edge 单次上限较长，按 200 字切分
  if (Date.now() > edgeCooldownUntil) {
    try {
      const chunks = splitText(text, 200);
      const parts = [];
      for (const c of chunks) parts.push(await edge.synthesize(c, rate || 1));
      if (parts.length && parts[0].length > 0) return Buffer.concat(parts);
      throw new Error('Edge 返回空音频');
    } catch (e) {
      // 失败后 10 分钟内不再尝试 Edge，直接走百度
      edgeCooldownUntil = Date.now() + 10 * 60 * 1000;
      console.log('[tts] edge failed, fallback baidu:', e.message);
    }
  }
  return baidu(text, rate);
}

module.exports = { synthesize, splitText, baidu };
