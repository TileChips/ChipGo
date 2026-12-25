export const workbenchTabs = ['overview','spec','flow','issues','ppa','history'];
// Keep saved API scripts/bookmarks useful while rendering results only once.
export const canonicalWorkbenchTab = tab => tab === 'delivery' ? 'overview' : tab;
