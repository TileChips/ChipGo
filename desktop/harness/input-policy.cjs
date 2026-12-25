// Match individual path components in both the desktop and browser file views.
const credentials = /^(?:\.ssh|\.aws|\.docker|\.kube|\.env(?:\..*)?|settings\.json|\.npmrc|\.yarnrc|\.pypirc|\.netrc|_netrc|\.git-credentials|\.gitconfig|credentials(?:[._-].*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|.*\.(?:pem|key|p12|pfx|jks|keystore))$/i;
const runtime = /^(?:\.git|node_modules|\.runtime|\.chipgo|\.chipmind|\.venv|venv|__pycache__|dsh-home|session_projcache)$/i;

function exclusion(name) {
  // Windows also resolves a trailing space or period to the unadorned name.
  const component = name.replace(/[. ]+$/, '');
  if (credentials.test(component)) return 'credentials';
  if (runtime.test(component)) return 'dependency-or-runtime';
  return null;
}

module.exports = {exclusion};
