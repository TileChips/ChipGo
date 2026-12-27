import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';

// Only called after trial-mode and operator credential checks in the HTTP server.
export async function handleUI({
  req,
  res,
  url,
  parts,
  route,
  send,
  adapter,
  bodyOf,
  key,
  apiError,
}) {
  if (req.method === 'GET' && route === 'ui/capabilities')
    return send(200, adapter.ui.capabilities());
  if (req.method === 'GET' && route === 'ui/tool-catalog')
    return send(200, {tools: adapter.toolCatalog(url.searchParams.get('sessionId'))});
  if (req.method === 'GET' && route === 'ui/execution-timeline' && adapter.executionTimeline)
    return send(
      200,
      await adapter.executionTimeline(
        url.searchParams.get('sessionId'),
        url.searchParams.get('runId'),
      ),
    );
  if (
    ['GET', 'POST'].includes(req.method) &&
    route === 'ui/environment-check' &&
    adapter.environmentCheck
  )
    return send(
      200,
      await adapter.environmentCheck(url.searchParams.get('sessionId'), req.method === 'POST'),
    );
  if (
    ['GET', 'POST'].includes(req.method) &&
    route === 'ui/execution-target' &&
    adapter.executionTarget
  )
    return send(
      200,
      await adapter.executionTarget(req.method === 'POST' ? await bodyOf(req) : null),
    );
  if (req.method === 'POST' && route === 'ui/ssh-evidence' && adapter.sshEvidence)
    return send(200, await adapter.sshEvidence(await bodyOf(req)));
  if (req.method === 'POST' && route === 'ui/call')
    return send(200, await adapter.ui.call(await bodyOf(req, 64 * 1024 * 1024), key(req)));
  if (['GET', 'HEAD'].includes(req.method) && route === 'ui/file') {
    const abort = new AbortController();
    const closed = () => abort.abort();
    res.on('close', closed);
    try {
      const response = await adapter.ui.file(url.search, req.method, abort.signal);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) await pipeline(Readable.fromWeb(response.body), res);
      else res.end();
    } finally {
      res.off('close', closed);
    }
    return;
  }
  if (req.method === 'POST' && route === 'ui/streams')
    return send(201, adapter.ui.open(await bodyOf(req)));
  if (parts[2] === 'streams' && parts[3]) {
    if (req.method === 'GET' && parts.length === 4)
      return send(200, adapter.ui.poll(parts[3], Number(url.searchParams.get('cursor') || 0)));
    if (req.method === 'POST' && parts.length === 5 && parts[4] === 'input')
      return send(200, adapter.ui.input(parts[3], await bodyOf(req)));
    if (req.method === 'DELETE' && parts.length === 4)
      return send(200, adapter.ui.closeStream(parts[3]));
  }
  if (req.method === 'POST' && route === 'ui/desktop') {
    const body = await bodyOf(req);
    const result = await adapter.ui.desktop(body, key(req));
    // Flush the durable job receipt to the caller before a native restart
    // terminates this Host. A same-key retry can dispatch a queued job.
    res.once('finish', () => adapter.ui.dispatchDesktop(result, body));
    return send(202, result);
  }
  if (req.method === 'GET' && parts[2] === 'desktop' && parts[3] === 'jobs' && parts.length === 5)
    return send(200, adapter.ui.job(parts[4]));
  throw apiError(404, 'NOT_FOUND', 'Unknown UI API endpoint');
}
