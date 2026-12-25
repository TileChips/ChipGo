// Shared, closed vocabulary for the desktop preference and presentation API.
const accentThemes = ['glacier', 'jade', 'amber', 'iris'];
const themes = [...accentThemes, 'classic'];
const defaultTheme = 'glacier';
const densities = ['comfortable', 'standard', 'compact'];
const defaultDensity = 'standard';
module.exports = {accentThemes, themes, defaultTheme, densities, defaultDensity};
