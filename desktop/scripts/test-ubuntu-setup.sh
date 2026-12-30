#!/usr/bin/env bash
# Run on the disposable Ubuntu packaging runner only. Exercise the real
# maintainer scripts without ever using the runner's home as a test profile.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && -n ${RUNNER_TEMP:-} ]]
[[ ! -e /opt/chipgo && ! -e /etc/apparmor.d/org.agenticeda.studio ]]
if dpkg-query --show chipgo >/dev/null 2>&1; then
  echo 'Refusing to replace a pre-existing package.' >&2
  exit 1
fi
deb=$(realpath "$1")
[[ $(dpkg-deb -f "$deb" Package) == chipgo && $(dpkg-deb -f "$deb" Architecture) == amd64 ]]
version=$(dpkg-deb -f "$deb" Version)
desktop=/usr/share/applications/org.agenticeda.studio.desktop
icon=/usr/share/icons/hicolor/512x512/apps/org.agenticeda.studio.png
policy=/etc/apparmor.d/org.agenticeda.studio
app=/opt/chipgo/chipgo
profile=$(mktemp -d "$RUNNER_TEMP/chipgo-deb.XXXXXX")
trap 'rm -rf -- "$profile"' EXIT
export XDG_CONFIG_HOME="$profile/config"
mkdir -p "$XDG_CONFIG_HOME/eda-agent-studio/dsh-home"
sentinel="$XDG_CONFIG_HOME/eda-agent-studio/dsh-home/project-marker"
printf 'keep project and sessions\n' > "$sentinel"
install_package() {
  if ! sudo env DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=3 install --no-install-recommends -y -- "$deb"; then
    sudo apt-get -o Acquire::Retries=3 update
    sudo env DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=3 install --no-install-recommends -y -- "$deb"
  fi
  [[ $(dpkg-query -W -f='${Version}' chipgo) == "$version" && -x "$app" && -f "$desktop" && -f "$policy" && -f "$icon" ]]
}
install_package
sudo dpkg -i "$deb"
[[ -x "$app" && $(cat "$sentinel") == 'keep project and sessions' ]]
sudo dpkg --remove chipgo
[[ ! -e "$app" && ! -e "$desktop" && ! -e "$icon" && -f "$policy" ]]
sudo dpkg --purge chipgo
[[ ! -e "$policy" && $(cat "$sentinel") == 'keep project and sessions' ]]
echo 'Ubuntu install, in-place reinstall, removal and purge passed.'
