'use strict';
const {checkHostConnection, fetchLocalApi} = require('../api-connection.cjs');

// The same gate protects uninstall and update. Freeze new writes before
// checking the active operations, then recheck the Host identity. Even a
// failed handshake must be paired with a resume on the original Host.
async function freezeHost({state, apiDiscoveryFile, userData}, {host, id}) {
  const pid = host?.proc?.pid;
  if (!pid || state.host !== host || state.quitting) return false;
  await host.componentControl('component-freeze', 'component-frozen', id);
  const selected = await checkHostConnection(apiDiscoveryFile(), {pid, timeoutMs: 5000});
  if (!selected || state.host !== host) return false;
  const health = await fetchLocalApi(selected, '/v1/health', {timeoutMs: 5000});
  const info = await health.json();
  return (
    health.ok &&
    info.hostPid === pid &&
    info.componentTrial === true &&
    info.activeOperations === 0 &&
    !state.quitting &&
    state.host === host &&
    host.proc?.pid === pid &&
    require('./desktop-components.cjs').canSwitch(userData, pid)
  );
}

async function resumeHost(freeze, log) {
  if (!freeze?.host) return;
  try {
    await freeze.host.componentControl('component-resume', 'component-resumed', freeze.id);
  } catch (error) {
    log('Maintenance resume failed: ' + error.message);
  }
}

module.exports = {freezeHost, resumeHost};
