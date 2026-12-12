'use strict';
/* Edge TTS（在线，微软神经网络语音）。失败时由上层回退到百度 TTS */

const crypto = require('crypto');
const WebSocket = require('./wsruntime');

const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const CHROMIUM_VERSION = '130.0.2849.68';

function secMsGec() {
  const WIN_EPOCH = 11644473600;
  let ticks = Math.floor(Date.now() / 1000) + WIN_EPOCH;
  ticks -= ticks % 300;
  ticks *= 10000000;
  return crypto.createHash('sha256').update(String(ticks) + TRUSTED_CLIENT_TOKEN).digest('hex').toUpperCase();
}

function escapeXml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function synthesize(text, rate, voice) {
  return new Promise((resolve, reject) => {
    const connId = crypto.randomUUID().replace(/-/g, '');
    const url = 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1'
      + '?TrustedClientToken=' + TRUSTED_CLIENT_TOKEN
      + '&Sec-MS-GEC=' + secMsGec()
      + '&Sec-MS-GEC-Version=1-' + CHROMIUM_VERSION
      + '&ConnectionId=' + connId;

    let ws;
    try {
      ws = new WebSocket(url, {
        headers: {
          Pragma: 'no-cache',
          'Cache-Control': 'no-cache',
          Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
        },
        timeout: 8000,
      });
    } catch (e) {
      return reject(e);
    }

    const parts = [];
    const timer = setTimeout(() => { try { ws.terminate(); } catch (e) {} reject(new Error('Edge TTS 超时')); }, 20000);
    const done = (err, buf) => {
      clearTimeout(timer);
      try { ws.close(); } catch (e) {}
      if (err) reject(err); else resolve(buf);
    };

    ws.on('open', () => {
      const r = Math.min(2, Math.max(-2, Math.round((rate - 1) * 2)));
      const rateStr = (r >= 0 ? '+' : '') + (r * 20) + '%';
      const cfg = 'Content-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n' +
        JSON.stringify({ context: { synthesis: { audio: { metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' }, outputFormat: 'audio-24khz-48kbitrate-mono-mp3' } } } });
      ws.send(cfg);
      const ssml = 'X-RequestId:' + crypto.randomUUID().replace(/-/g, '')
        + '\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:' + new Date().toISOString() + '\r\nPath:ssml\r\n\r\n'
        + '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN">'
        + '<voice name="' + (voice || 'zh-CN-XiaoxiaoNeural') + '">'
        + '<prosody rate="' + rateStr + '" pitch="+0Hz">' + escapeXml(text) + '</prosody></voice></speak>';
      ws.send(ssml);
    });

    ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        if (data.toString('utf8').indexOf('Path:turn.end') >= 0) done(null, Buffer.concat(parts));
        return;
      }
      const buf = Buffer.from(data);
      const headerLen = buf.readUInt16BE(0);
      const header = buf.slice(2, 2 + headerLen).toString('utf8');
      if (header.indexOf('Path:audio') >= 0) parts.push(buf.slice(2 + headerLen));
    });

    ws.on('error', (e) => done(new Error('Edge TTS: ' + (e && e.message ? e.message : '连接失败'))));
    ws.on('close', () => { if (!parts.length) done(new Error('Edge TTS: 无音频返回')); });
  });
}

module.exports = { synthesize };
