import panelCatalog from '../../../../desktop/src/runtime/panel-catalog.json' with {type:'json'};

export {panelCatalog};

export function chooseModules(catalog, disabled) {
  const off = new Set(Array.isArray(disabled) ? disabled : []);
  return catalog.filter(item => item.required || !off.has(item.id)).map(item => item.id);
}
