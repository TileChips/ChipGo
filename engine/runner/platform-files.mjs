import providers from '../chipgo_engine/flow-providers.json' with {type:'json'};

// Only metadata belongs in the Host. Physical assets travel with the engine.
export const platformFiles = [
  'platforms/index.json',
  ...Object.keys(providers.builtin).flatMap(id => ['platform.json', 'lock.json'].map(file => `platforms/${id}/${file}`)),
];
