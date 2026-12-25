# SSH toolchain

On an Ubuntu Server 26.04 LTS x86_64 instance with sudo, run the command below. It installs host dependencies and Docker, pulls the ORFS, simulation and KLayout environments from Docker Hub, and uses the host’s existing SSH server and keys. The ORFS image includes Nangate45 typical and FreePDK45 rules.

Toolchain **0.1.0** uses the `v2` simulation image with Icarus Verilog 13.0 and Verilator 5.040. Copy the [deployment script](deploy.sh) from this checkout to the server and run these commands from its directory.

```bash
bash deploy.sh --help
sudo bash deploy.sh --version 0.1.0 --ssh-user "$USER"
```

The script pulls both execution images by digest and verifies the SHA-256 of the KLayout component. It grants the selected user Docker group membership, which provides host administrator privileges. Reconnect over SSH, select the SSH backend in the workbench, and enter a host-key-verified SSH alias and a remote workspace. The server needs access to Docker Hub and an Ubuntu APT mirror.

| Purpose | Image |
| --- | --- |
| ORFS implementation and process libraries | `docker.io/ericyexuanzhe/chipmind-toolchain@sha256:ee88641037a1c8e3403203bdca2b6256bf44a7957fa26719c8463ba638d76f9d` |
| Simulation | `docker.io/ericyexuanzhe/chipmind-toolchain@sha256:155a324ef9cbf030c0eaa8aa6fdbf0c212df0bc10dabdcdb4e3703161a68fb19` |

[SSH configuration](../../docs/en/SSH_BACKEND.md)
