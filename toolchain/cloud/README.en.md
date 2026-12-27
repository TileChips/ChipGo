# SSH server toolchain

Use an Ubuntu Server 26.04 LTS x86_64 host with an existing SSH service and access to an Ubuntu APT mirror and the OCI registry. Copy the [deployment script](deploy.sh) to the server and run these commands from its directory.

The default is `chipgo/chipgo-toolchain` on Docker Hub, pinned by digest. To use a mirror with the same digest, pass `CHIPGO_EDA_REPOSITORY` to the script.

```bash
bash deploy.sh --help
sudo bash deploy.sh --version 0.1.0 --ssh-user "$USER"
```

The script installs Docker and Python, pulls one EDA image by digest and checks its local ID, platform, tools, process assets and simulator behavior. ORFS, KLayout, Verilator and Icarus Verilog share the [locked image](../../engine/chipgo_engine/orfs-lock.json).

`--ssh-user` grants the selected user Docker group membership, **which provides host administrator privileges**. Reconnect over SSH, then select the verified SSH alias and remote workspace in the workbench. [SSH configuration](../../docs/en/SSH_BACKEND.md)
