import providers from '../eda/flow-providers.json' with {type:'json'};

// Only metadata belongs in the Host. Physical assets travel with the engine.
export const platformFiles = [
  'eda/platforms/index.json',
  ...Object.keys(providers.builtin).flatMap(id => ['platform.json', 'lock.json'].map(file => `eda/platforms/${id}/${file}`)),
];
