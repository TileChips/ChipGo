const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function createTestProfile(prefix) {
  // The local API requires trusted credential ancestors. A Windows runner can
  // check out the repository on a shared drive outside the user's profile.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const expected = fs.realpathSync(directory);
  return {
    directory,
    finish(testInfo, succeeded, evidence = []) {
      if (!succeeded || process.env.CHIPGO_KEEP_TEST_PROFILE === '1') return;
      if (fs.realpathSync(directory) !== expected || fs.lstatSync(directory).isSymbolicLink()) {
        throw Error('Temporary test profile changed identity');
      }
      for (const file of fs.readdirSync(directory, {withFileTypes: true})) {
        if (!file.isFile()) continue;
        const group = path.extname(file.name) === '.png' ? 'screenshots' : evidence.includes(file.name) ? 'evidence' : null;
        if (!group) continue;
        const destination = testInfo.outputPath(group, file.name);
        fs.mkdirSync(path.dirname(destination), {recursive: true});
        fs.copyFileSync(path.join(directory, file.name), destination);
      }
      fs.rmSync(directory, {recursive: true, force: true, maxRetries: 3, retryDelay: 100});
    },
  };
}

module.exports = {createTestProfile};
