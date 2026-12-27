const {exclusion} = require('../../../engine/runner/input-policy.cjs');
const privateDirectories = /^(?:\.git|\.runtime|dsh-home|session_projcache)[. ]*$/i;
const BINARY_EXTENSIONS = /\.(?:gds(?:ii)?|oas|odb|db|sqlite3?|zip|gz|bz2|xz|7z|tar|png|jpe?g|gif|webp|bmp|ico|pdf|docx?|xlsx?|pptx?|exe|dll|so|dylib|o|a|class|jar|bin|woff2?)$/i;

function visibleName(name) {
  return typeof name==='string'&&name!==''&&name!=='.'&&name!=='..'&&
    !/[\\/:\x00-\x1f]/.test(name)&&exclusion(name)!=='credentials'&&!privateDirectories.test(name);
}
function canPreview(name) {
  return visibleName(name)&&(!BINARY_EXTENSIONS.test(name)||/\.pdf$/i.test(name));
}
function treeEntries(entries,directory='') {
  return entries.filter(entry=>visibleName(entry.name)&&['file','directory'].includes(entry.type))
    .map(entry=>({
      name:entry.name,path:(directory?directory+'/':'')+entry.name,kind:entry.type,
      ...(entry.type==='file'&&!canPreview(entry.name)?{previewable:false}:{}),
    }));
}
module.exports={canPreview,treeEntries,visibleName};
