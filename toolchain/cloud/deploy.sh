#!/usr/bin/env bash
# Provision the locked ChipGO SSH execution toolchain on Ubuntu Server 26.04.
set -Eeuo pipefail

# BEGIN generated toolchain
version=0.1.0
architecture=linux/amd64
image_id=sha256:c15d48c75a6db79d3f2f38be9971d9b99d18d6c5a698c7ea2cdbae5744461665
image_config=sha256:3918cca04dec42ae519b5ea6cdeeb1ff1f85ef461771f65cf46410f4a76dfa69
image_ref=docker.io/chipgo/chipgo-toolchain@sha256:c15d48c75a6db79d3f2f38be9971d9b99d18d6c5a698c7ea2cdbae5744461665
image_published=yes
environment=/OpenROAD-flow-scripts/env.sh
openroad=/OpenROAD-flow-scripts/tools/install/OpenROAD/bin/openroad
yosys=/OpenROAD-flow-scripts/tools/install/yosys/bin/yosys
klayout_cmd=klayout
liberty=/OpenROAD-flow-scripts/flow/platforms/nangate45/lib/NangateOpenCellLibrary_typical.lib
liberty_sha=8d540a4d4cf6d09d27c87ad067857a9c0c2eeb023ab7a56e058cd3113db4e9b1
drc=/OpenROAD-flow-scripts/flow/platforms/nangate45/drc/FreePDK45.lydrc
drc_sha=4e35cad6786f21c6e233fb606bea59bb44e1a12713008cf7367d65a1a3de2147
# END generated toolchain
release=$version
install_root=/usr/local/lib/chipgo

usage() {
    echo "Usage: sudo bash deploy.sh [--ssh-user LOGIN] [--version $release]"
}

fail() {
    echo "$*" >&2
    exit 1
}

ssh_user=
while (($#)); do
    case "$1" in
        --ssh-user)
            (($# >= 2)) || fail 'Missing SSH user'
            ssh_user=$2
            shift 2
            ;;
        --version) (($# >= 2)) || fail 'Missing version'; version=$2; shift 2 ;;
        --help|-h) usage; exit 0 ;;
        *) usage >&2; exit 2 ;;
    esac
done

[[ $EUID == 0 ]] || fail 'Run with sudo to install host dependencies and pull the EDA image.'
source /etc/os-release
[[ $ID == ubuntu && $VERSION_ID == 26.04 && $(uname -m) == x86_64 ]] ||
    fail 'This toolchain requires Ubuntu 26.04 LTS on x86_64.'
if [[ -n $ssh_user ]]; then
    [[ $ssh_user =~ ^[a-z_][a-z0-9_-]*$ ]] || fail 'Specify an existing non-root SSH login.'
    uid=$(id -u -- "$ssh_user") || fail 'Specify an existing non-root SSH login.'
    [[ $uid != 0 ]] || fail 'Specify an existing non-root SSH login.'
fi
[[ $version == "$release" ]] || fail 'Use the deploy script for the requested toolchain version.'

# A mirror must carry the same pinned OCI manifest.
if [[ -n ${CHIPGO_EDA_REPOSITORY:-} ]]; then
    [[ $CHIPGO_EDA_REPOSITORY =~ ^[a-z0-9][a-z0-9.:/_-]+$ ]] || fail 'Invalid OCI repository'
    image_ref="${CHIPGO_EDA_REPOSITORY}@${image_id}"
elif [[ $image_published != yes ]]; then
    fail 'No public EDA image is configured. Set CHIPGO_EDA_REPOSITORY to a verified mirror.'
fi

exec 9>/run/lock/chipgo-cloud-toolchain.lock
flock 9
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l
packages=(ca-certificates python3)
if ! command -v dockerd >/dev/null || [[ ! -x /usr/bin/docker ]]; then
    packages+=(docker.io)
fi
apt-get -q -o Acquire::Retries=3 update
apt-get -q -y -o Acquire::Retries=3 --no-install-recommends install "${packages[@]}"
systemctl enable --now docker.service

docker_local() {
    env -u DOCKER_CONTEXT -u DOCKER_HOST /usr/bin/docker --host unix:///var/run/docker.sock "$@"
}
docker_local pull --platform "$architecture" "$image_ref"

check_image() {
    local actual
    actual=$(docker_local image inspect "$1" --format '{{.Id}} {{.Os}}/{{.Architecture}}')
    [[ $actual == "$2 $architecture" || $actual == "$3 $architecture" ]] ||
        fail "Unexpected image identity for $1"
    [[ $(docker_local image inspect "${actual%% *}" --format '{{.Id}} {{.Os}}/{{.Architecture}}') == "$actual" ]] ||
        fail "Cannot resolve local image for $1"
    printf '%s' "${actual%% *}"
}
local_id=$(check_image "$image_ref" "$image_id" "$image_config")
docker_local run --rm --pull=never --platform "$architecture" --network none --entrypoint bash "$local_id" -ec '
    source "$1"
    "$2" -V
    "$3" -version
    "$4" -v
    test -s "$FLOW_HOME/Makefile"
    printf "%s  %s\n" "$6" "$5" "$8" "$7" | sha256sum -c -
    verilator --version > /tmp/verilator
    iverilog -V >/tmp/compiler 2>&1
    vvp -V >/tmp/runtime 2>&1
    grep -Eq "^Verilator ([5-9]|[1-9][0-9]+)\." /tmp/verilator
    compiler=$(sed -nE "s/^Icarus Verilog version ([0-9]+\.[0-9]+).*/\1/p" /tmp/compiler)
    runtime=$(sed -nE "s/^Icarus Verilog runtime version ([0-9]+\.[0-9]+).*/\1/p" /tmp/runtime)
    test "${compiler%%.*}" -ge 11 && test "$compiler" = "$runtime" || exit 1
    echo "module tb; initial #1 \$finish; endmodule" >/tmp/tb.sv
    verilator --lint-only --timing /tmp/tb.sv
    iverilog -g2012 -o /tmp/tb /tmp/tb.sv
    vvp /tmp/tb
' probe "$environment" "$yosys" "$openroad" "$klayout_cmd" "$liberty" "$liberty_sha" "$drc" "$drc_sha"

install -d -m 755 "$install_root"
staged=$(mktemp "$install_root/.image.XXXXXXXX")
trap 'rm -f -- "$staged"' EXIT
printf '{"%s":"%s"}\n' "$image_id" "$local_id" > "$staged"
chmod 644 "$staged"
mv -T -- "$staged" "$install_root/docker-image-ids.json"

if [[ -n $ssh_user ]]; then
    usermod -aG docker "$ssh_user"
    runuser -u "$ssh_user" -- env -u DOCKER_CONTEXT -u DOCKER_HOST \
        /usr/bin/docker --host unix:///var/run/docker.sock image inspect "$local_id" >/dev/null
    home=$(getent passwd "$ssh_user" | cut -d: -f6)
    echo "Start a new SSH session as $ssh_user and use $home/chipgo-workspace as the remote workspace."
fi
echo "ChipGO Toolchain $version is ready. Image: $local_id"
