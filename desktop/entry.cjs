// Electron and the standalone Node Host use one copy of the workspace modules.
const path = require('node:path');
require(path.join(process.resourcesPath, 'app.asar.unpacked', 'desktop/src/main.cjs'));
