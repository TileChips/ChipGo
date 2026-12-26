'use strict';

// Only the Electron parent can open its Host. A tool argument, UI event, or
// persisted profile setting cannot complete a trial.
function installTrialGate(channel, id) {
  let locked = Boolean(id);
  function release(message) {
    if (message?.type !== 'component-healthy' || message.id !== id) return;
    locked = false;
    channel.off('message', release);
    channel.send({type: 'component-open', id});
  }
  if (locked) channel.on('message', release);
  return () => locked;
}

function installUpdateGate(channel, trial) {
  let freezeId;
  channel.on('message', (message) => {
    if (trial() || !message?.id) return;
    if (message.type === 'component-freeze' && !freezeId) {
      freezeId = message.id;
      channel.send({type: 'component-frozen', id: freezeId});
    } else if (message.type === 'component-resume' && message.id === freezeId) {
      freezeId = undefined;
      channel.send({type: 'component-resumed', id: message.id});
    }
  });
  return () => trial() || !!freezeId;
}

// Worker threads inherit Node's preload scripts and environment but do not
// have the parent Host's IPC channel. The marker belongs to the Host only.
const trialId = require('node:worker_threads').isMainThread
  ? process.env.CHIPGO_COMPONENT_TRIAL
  : undefined;
delete process.env.CHIPGO_COMPONENT_TRIAL;
const trial = installTrialGate(process, trialId);
const inTrial = process.send ? installUpdateGate(process, trial) : trial;
if (trial()) {
  if (!process.connected) process.exit(1);
  process.once('disconnect', () => {
    if (inTrial()) process.exit(1);
  });
}
module.exports = {installTrialGate, installUpdateGate, inTrial};
