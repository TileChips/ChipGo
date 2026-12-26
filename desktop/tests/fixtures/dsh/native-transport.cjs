const environment = require('../../../../engine/runner/environment-command.cjs');

const environmentCommand = environment.environmentCommand;
environment.environmentCommand = (argv, ...options) => {
  if (argv[3] === 'wslpath' && argv[4] === '-a' && argv[5] === '-u') {
    return {
      executable: process.execPath,
      args: ['-e', 'console.log(require("node:path").resolve(process.argv[1]))', argv[6]],
    };
  }
  if (argv[3] === 'python3' && argv[4] === '-c' && argv[5]?.includes('WSL input hash mismatch:')) {
    return {executable: 'python', args: argv.slice(4)};
  }
  return environmentCommand(argv, ...options);
};
