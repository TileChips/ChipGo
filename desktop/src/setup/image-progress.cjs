'use strict';

const http = require('node:http');
const {createInterface} = require('node:readline');

// Docker reports layers concurrently and repeats cumulative counters. Only
// count downloaded bytes, never extraction, cached layers or repeated events.
function downloadMeter(notify, clock = Date.now) {
  const layers = new Map();
  const start = clock();
  let last = -Infinity;
  let measured = false;
  return ({id, status, progressDetail}) => {
    if (!id) return;
    const prior = layers.get(id);
    // A layer can be queued long before Docker reports its compressed size.
    // Do not show a percentage or ETA while any announced size is unknown.
    if (status === 'Pulling fs layer' || status === 'Waiting') {
      if (prior) return;
      layers.set(id, {current:0, total:0});
    } else if (status === 'Already exists') {
      if (!layers.delete(id)) return;
    } else if (status === 'Download complete' || status === 'Pull complete') {
      if (!prior?.total || prior.current === prior.total) return;
      prior.current = prior.total;
    } else if (status === 'Downloading') {
      const current = progressDetail?.current ?? prior?.current ?? 0;
      const total = progressDetail?.total || prior?.total || 0;
      if (!Number.isSafeInteger(current) || !Number.isSafeInteger(total) ||
          current < 0 || total < 0 || (total && current > total)) return;
      layers.set(id, {current, total});
    } else return;
    const now = clock();
    let bytes = 0, size = 0;
    for (const layer of layers.values()) {
      bytes += layer.current;
      size = size === null || !layer.total ? null : size + layer.total;
    }
    if ((!bytes && !size) || (now - last < 250 && bytes !== size && measured === !!size)) return;
    last = now;
    measured = !!size;
    const speed = now > start ? bytes * 1000 / (now - start) : 0;
    notify({stage:'image-pull', bytes, size, speed, remaining:speed && size ? Math.ceil((size - bytes) / speed) : null});
  };
}

function progressLabel({bytes, size, speed, remaining}, english) {
  const max = size || bytes;
  const [unit, scale, digits] = max >= 2**30 ? ['GiB',2**30,2] : max >= 2**20 ? ['MiB',2**20,1]
    : max >= 1024 ? ['KiB',1024,1] : ['B',1,0];
  const amount = n => (n / scale).toFixed(digits);
  const total = size ? ' / ' + amount(size) : '';
  const parts = [amount(bytes) + total + ' ' + unit];
  if (speed && bytes !== size) {
    if (speed >= 2**20) parts.push((speed / 2**20).toFixed(1) + ' MiB/s');
    else if (speed >= 1024) parts.push(Math.round(speed / 1024) + ' KiB/s');
    else parts.push(Math.round(speed) + ' B/s');
  }
  if (remaining > 0) {
    const minutes = remaining >= 60;
    const value = minutes ? Math.ceil(remaining / 60) : remaining;
    parts.push(english ? '~' + value + (minutes ? 'm' : 's') : '约 ' + value + (minutes ? ' 分钟' : ' 秒'));
  }
  return parts.join(' · ');
}

function progressDetail(sample) {
  return {
    percent: sample.size ? Math.floor(sample.bytes / sample.size * 100) : null,
    en: progressLabel(sample,true),
    zh: progressLabel(sample,false),
  };
}

function engineSocket(endpoint, platform = process.platform) {
  if (endpoint.startsWith('unix:///')) return endpoint.slice('unix://'.length);
  // Only local Windows named pipes. Other Docker transports stay on the CLI.
  if (platform === 'win32' && /^npipe:\/\/\/\/\.\/pipe\/[\w.-]+$/.test(endpoint))
    return endpoint.slice('npipe://'.length).replaceAll('/','\\');
}

// Only the public, pinned Hub image uses the local Engine stream. The CLI
// handles private mirrors, credential helpers and unsupported transports.
async function pullImage(endpoint, ref, platform, notify, cli) {
  const fallback = () => cli(['pull','--platform='+platform,ref]);
  const socketPath = engineSocket(endpoint);
  if (!socketPath ||
      !/^docker\.io\/chipgo\/chipgo-toolchain@sha256:[a-f0-9]{64}$/.test(ref)) return fallback();
  const [fromImage, tag] = ref.split('@');
  const query = new URLSearchParams({fromImage, tag, platform});
  const response = await new Promise(resolve => {
    const request = http.request({
      socketPath, method:'POST',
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

module.exports = {downloadMeter, progressLabel, progressDetail, engineSocket, pullImage};
