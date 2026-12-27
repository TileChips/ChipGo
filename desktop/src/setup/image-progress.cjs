'use strict';

const http = require('node:http');
const {createInterface} = require('node:readline');

// Docker reports layers concurrently and repeats cumulative counters. Only
// count downloaded bytes, never extraction, cached layers or repeated events.
function downloadMeter(notify, clock = Date.now) {
  const layers = new Map();
  const start = clock();
  let last = -Infinity;
  return ({id, status, progressDetail}) => {
    if (!id || status !== 'Downloading') return;
    const {current, total} = progressDetail || {};
    if (!Number.isSafeInteger(current) || !Number.isSafeInteger(total) ||
        current < 0 || current > total || total <= 0) return;
    layers.set(id, {current, total});
    const now = clock();
    if (now - last < 250) return;
    last = now;
    let bytes = 0, size = 0;
    for (const layer of layers.values()) {
      bytes += layer.current;
      size += layer.total;
    }
    const speed = now > start ? bytes * 1000 / (now - start) : 0;
    notify({stage:'image-pull', bytes, size, speed, remaining:speed ? Math.ceil((size - bytes) / speed) : null});
  };
}

function progressLabel({bytes, size, speed, remaining}, english) {
  const mib = n => (n / 1048576).toFixed(1);
  const time = remaining > 0 ? (english ? ' · ~' + remaining + 's' : ' · 约 ' + remaining + ' 秒') : '';
  return (english ? 'Reported layers ' : '已报告分层 ') + mib(bytes) + ' / ' + mib(size) +
    ' MiB' + (speed ? ' · ' + mib(speed) + ' MiB/s' : '') + time;
}

// Only the public, pinned Hub image uses the local Engine stream. The CLI
// handles private mirrors, credential helpers and unsupported transports.
async function pullImage(endpoint, ref, platform, notify, cli) {
  const fallback = () => cli(['pull','--platform='+platform,ref]);
  if (!endpoint.startsWith('unix:///') ||
      !/^docker\.io\/chipgo\/chipgo-toolchain@sha256:[a-f0-9]{64}$/.test(ref)) return fallback();
  const [fromImage, tag] = ref.split('@');
  const query = new URLSearchParams({fromImage, tag, platform});
  const response = await new Promise(resolve => {
    const request = http.request({
      socketPath:endpoint.slice('unix://'.length), method:'POST',
      path:'/images/create?' + query, agent:false, timeout:90000,
    }, resolve);
    request.on('timeout', () => request.destroy(Error('Docker download timed out')));
    request.on('error', () => resolve(null));
    request.end();
  });
  if (!response || response.statusCode !== 200) {
    response?.destroy();
    return fallback();
  }
  const meter = downloadMeter(notify);
  try {
    for await (const line of createInterface({input:response, crlfDelay:Infinity})) {
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      if (event.error) {
        if (/unauthorized|denied|rate limit|toomanyrequests/i.test(event.error)) return fallback();
        throw Error(String(event.error).slice(0,500));
      }
      meter(event);
    }
    if (!response.complete) throw Error('Incomplete Docker download');
  } finally {
    response.destroy();
  }
}

module.exports = {downloadMeter, progressLabel, pullImage};
