// Read Mach-O CPU headers without executing the target binary.
exports.machoArchitectures = buffer => {
  if (buffer.length < 8) return [];
  const names = {16777223:'x64',16777228:'arm64'};
  const magic = buffer.readUInt32BE(0);
  if (magic === 0xcffaedfe) return [names[buffer.readUInt32LE(4)]].filter(Boolean);
  if (magic === 0xfeedfacf) return [names[buffer.readUInt32BE(4)]].filter(Boolean);
  if (![0xcafebabe,0xcafebabf].includes(magic)) return [];
  const count = buffer.readUInt32BE(4), stride = magic === 0xcafebabf ? 32 : 20;
  if (count > 32 || buffer.length < 8+count*stride) return [];
  return Array.from({length:count},(_,i)=>names[buffer.readUInt32BE(8+i*stride)]).filter(Boolean);
};
