const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {readJsonSafe} = require('./data-dir.cjs');
const requestTimeoutMs = 30_000;

function readConnection(file) {
  const connection = readJsonSafe(file);
  const url = URL.parse(connection?.url ?? '');
  if (connection?.apiVersion !== 1 || !Number.isSafeInteger(connection.pid) || connection.pid <= 0 ||
      !url || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw Error('Invalid or missing local API discovery record');
  }
  const token = fs.readFileSync(path.join(path.dirname(file), 'token'), 'utf8').trim();
  if (!token) throw Error('Missing local API token');
  return {file, url, connection, headers: {Authorization: 'Bearer ' + token}};
}

function localApiUrl(selected, route) {
  const url = new URL(route, selected.url);
  if (url.origin !== selected.url.origin || !url.pathname.startsWith('/v1/') || url.username || url.password)
    throw Error('Expected a local Agent API route');
  return url;
}

function fetchLocalApi(selected, route, {timeoutMs, ...options} = {}) {
  const url = localApiUrl(selected, route);
  // The Docker, image, toolchain and PDK probes each have their own deadlines.
  // A session-scoped run needs the same budget as a global environment check.
  if (url.pathname === '/v1/ui/environment-check' && options.method?.toUpperCase() === 'POST') {
    timeoutMs = 6 * 60_000;
  }
  if (timeoutMs != null) options.signal ??= AbortSignal.timeout(timeoutMs);
  return fetch(url, {
    ...options, headers: {...selected.headers, ...options.headers}, redirect: 'error',
  });
}

// A busy Host can publish its endpoint before the event loop can answer.
// Do not send credentials to a previous process or restart the new Host
// because its first authenticated health response took more than a second.
async function checkHostConnection(file, {pid, timeoutMs = requestTimeoutMs} = {}) {
  try {
    const selected = readConnection(file);
    if (pid != null && selected.connection.pid !== pid) return null;
    const response = await fetchLocalApi(selected, '/v1/health', {timeoutMs});
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const health = await response.json();
    if (health?.apiVersion === selected.connection.apiVersion && health.hostPid === selected.connection.pid) return selected;
  } catch {
    // Discovery records can disappear or be replaced during a Host restart.
  }
  return null;
}

function postLocalApiJson(selected, route, {headers,body,signal}) {
  // A download can outlive fetch's response-header timeout while SFTP is progressing.
  return new Promise((resolve,reject)=>{
    const request=http.request(localApiUrl(selected,route),{
      method:'POST',headers:{...selected.headers,...headers,'Content-Length':Buffer.byteLength(body)},signal,
    },async response=>{
      try {
        const chunks=[];
        for await(const chunk of response)chunks.push(chunk);
        resolve({ok:response.statusCode>=200 && response.statusCode<300,
          value:JSON.parse(Buffer.concat(chunks).toString('utf8'))});
      } catch(error) { reject(error); }
    });
    request.once('error',reject);
    request.end(body);
  });
}

module.exports = {readConnection, localApiUrl, fetchLocalApi, postLocalApiJson, checkHostConnection, requestTimeoutMs};
