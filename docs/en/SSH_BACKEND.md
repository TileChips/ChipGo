# Run physical design over SSH

## Choose the execution location in chat

For a new built-in ORFS task, request local execution or name an OpenSSH alias in the chat. ChipGO probes that environment and shows the selected location at confirmation. If the request omits the remote workspace, ChipGO uses the saved directory for that host or the remote account’s home directory plus `/chipgo`. The task retains the confirmed location.

## Switch the built-in ORFS target in the workbench

1. Install Python and OpenSSH on the computer running ChipGO. Under the same account, set up an OpenSSH alias that can connect noninteractively with a verified host key and supports SFTP.
2. Open **Design Workbench → Configuration → Runtime environment check** and set **ORFS execution location** to **SSH server**. Enter the alias and the private absolute workspace path, such as `eda-cloud` and `/srv/eda/chipgo`. Test the connection, then save.
3. Confirm a new physical design task to freeze its target. Switching back to **Local** also applies to newly confirmed tasks. To move a confirmed task, reconfirm its flow configuration in a new task version.

The server requires Python 3.10+. The built-in flow uses the locked ORFS and Icarus Docker images and the pinned KLayout LVS bundle on the server. Install the bundle under `/usr/local/lib/chipmind/klayout` or `desktop/eda/.runtime/toolchain/klayout` under the remote workspace, or set `CHIPGO_KLAYOUT_ROOT` in the noninteractive SSH environment. The connection check validates the pinned assets.

The same remote engine runs all seven stages, independent DRC/LVS and gate-level vector power. ChipGO uploads frozen workload inputs and downloads stage status, metrics, checkpoint indices, acceptance and power receipts, and final deliverables up to 16 MiB. After independent acceptance, the seven registered GDSII, netlist, DEF, ODB, SDC, SPEF and LEF deliverables for that attempt return automatically regardless of size. Larger files from other attempts are available on demand. The shared local cache reuses fixed toolchain files by image version, process and SHA-256.

Built-in ORFS cloud jobs determine parallelism from CPU affinity, Linux cgroup v2 quotas and available memory. OpenROAD and independent KLayout DRC use the CPU budget of their container. Algorithms such as global placement may select physical cores. Independent DRC on Nangate45 uses at most four threads when the GDSII is at most 512 KiB and both layout dimensions are at most 128 µm to reduce scheduling overhead on small jobs. When CPU and memory allow two groups to run together, Nangate45 GDSII over 512 KiB uses two batches. At 16 MiB it switches to 17 dependency groups. CONTACT.3 runs separately and antenna checks retain whole-chip connectivity. A 16-vCPU host runs up to eight groups concurrently, subject to memory headroom. Verification checks frozen GDS and source deck hashes, all 129 rule categories and the marker geometry of each group. Any group failure stops the DRC run. If merging fails, the remote verification directory retains the individual reports, scripts and input hash receipt under `drc-parts-*`. `drc-groups.json` records per-group script and report hashes, elapsed times and marker counts. The stage receipt records allocated CPUs and the DRC receipt records the thread count and number of rule groups executed. Each run calculates its own budget. On a shared server, use `resource-policy.json` in the remote workspace to set per-job limits, for example `{"maxCpus":16,"reservedMemoryMiB":4096}`. Both settings are optional. The default memory reserve is 20% of total memory, with a minimum of 1024 MiB.

The cloud job header shows two rings for server-wide CPU and memory usage. Hover for the host and sample time.

During execution, the workbench syncs changed stage receipts, metrics, substage output names and up to 2 KiB from the latest log. Idle polling backs off to 20 seconds. Stage receipts return independently of layout export. Completed floorplan, placement, CTS and routing checkpoints automatically transfer uncompressed pages containing all placed instances and routing geometry. The viewer caches the result and reads routing pages for the current viewport. Switch checkpoints, zoom, toggle layers or locate a net or instance.

Intermediate ODBs, RTLIL, routing guides, full logs, KLayout databases, previews and VCDs stay on the server. Filter and download them in **Flow → SSH remote files**, or use `eda_ssh_evidence`. Interrupted transfers retain the partial file and resume when the same file is requested again. ChipGO checks the file size and SHA-256 before publishing it locally. Downloaded evidence remains available offline. Resume and fetch deferred artifacts on the original target.

## Custom site toolchains

One flow binds to a Linux host that allows direct EDA execution. ChipGO freezes RTL, SDC, HEX files, and the input manifest locally. All seven remote stages and the independent verifier share the run's workspace. Source Hosts on Windows, Ubuntu, and macOS use local Python, `ssh`, and `sftp`. The server needs Python 3.10+, OpenSSH SFTP, and administrator-provisioned tools.

## Connect and register

1. Configure the OpenSSH alias under the same account that runs the source Host. The alias can set `User`, `Port`, `IdentityFile`, and `ProxyJump`. Add the verified fingerprint to `known_hosts`. Use `ssh-agent` for key unlocking and ensure the alias can connect with `BatchMode=yes`.
2. Copy the [example registry](../../desktop/examples/flow/registry.json) and its `adapter.py`. Set `sshTargets.lab.host` to the alias, `root` to a dedicated absolute POSIX directory, and `python` to the remote interpreter. The root path allows letters, digits, dots, underscores, hyphens, and slashes. The execution account must be able to create the directory or own the existing directory with exclusive write access. The optional `configFile` is the absolute path of an administrator-maintained OpenSSH configuration on the Host.
3. Set `CHIPGO_FLOW_REGISTRY` to the absolute registry path before starting the Host. Select `script-ssh-demo` in `chipgo-flow.json` or `task_propose.definition.flowProfile`. The example exercises the interface and produces `TEST_ONLY`.

The following excerpt shows the target binding. The example registry contains the complete profile.

```json
{
  "sshTargets": {
    "lab": {
      "host": "chipgo-eda",
      "root": "/srv/eda/users/engineer/chipgo",
      "python": "/usr/bin/python3"
    }
  }
}
```

A production profile uses `runtime: "ssh"` and `sshTarget: "lab"`. Set `technology.files` to server paths and pin their SHA-256 values in `technology.sha256`. Server-side preflight and stage execution validate the libraries and rule decks. Install the PDK on the execution server.

Each adapter declares `preflight` and `command` as argument arrays. Preflight checks the installed version and environment, prints the expected version, and returns an exit status. A wrapper can initialize environment modules and variables.

- `script` points to a wrapper beside the registry. Confirmation freezes the script. ChipGO uploads the snapshot and replaces a standalone `{script}` argument with its copy in the remote step directory.
- `remoteScript` points to a deployed server script. `scriptSha256` pins its contents, which are checked before calling it. Use `{script}` as a standalone argument, for example `"command":["/bin/bash","{script}"]`. Keep the tool in the foreground so the monitor can manage the process group, timeout, and cancellation.

## Run, collect evidence, and recover

See the adapter guide for stage probes, repair parameters, ROM inputs, and failure receipts. [Adapter diagnostics and recovery](ADAPTER_DIAGNOSTICS.md)

Use `eda_flow_profiles` to inspect target IDs, versions, and artifact formats. After confirmation, use `eda_preflight` and advance with `eda_begin`, `eda_review`, and `eda_advance`. Use `eda_resources` to read server memory. The adapter's `inputDir`, `inputManifest`, `inputs`, and `outputDir` contain server paths.

ChipGO saves the input lock before uploading. The server unpacks inputs into a temporary directory and checks their hashes before use. Steps exchange native databases on the server. They return `result.json`, execution and preflight logs, and reports referenced by metrics or acceptance. The independent verifier declares downloadable roles in `inputs`, including layout, netlist, constraints, and parasitics. It reads the delivery files on the server. The local acceptance step checks downloaded files, report hashes, timing corners, and the frozen contract. [Adapter protocol](FLOW_ADAPTERS.md)

`eda_status({run})` returns `remoteExecution` with the target, stage, adapter, job ID, and latest server status. The local worker reconnects after a disconnect. After a restart, use `eda_recover({run,resume:true})` on the original run to reconnect to a reviewed and started stage and keep collecting results from the same attempt. Keep the original account, host trust, and workspace available. The remote monitor enforces the deadline even when the local computer is off.

`eda_cancel({run})` records the request to stop. While disconnected, the workbench shows that it is waiting for the server. After reconnecting, the monitor that owns the job lock stops the process group and writes a receipt. If the job was moved or the monitor disappeared without a final receipt, check the server records by job ID. The administrator manages retention for checkpoints and audits. The transport supports direct execution on one server. Scheduler submission needs a separate integration.

## Verify the setup

Under a separate test account with SSH configured, set `CHIPGO_TEST_SSH_TARGET` to the JSON value of `sshTargets.lab` and run `npm run test:flow-profiles -- --grep script-ssh-demo`. Use `CHIPGO_TEST_SSH_TECH` for a test library installed only on the server. Fault tests use a separate `configFile`. On a Windows test machine, set `CHIPGO_TEST_SSH_FAULT` to `recover` or `cancel`. The recovery test stops the temporary supervisor after checking its session, while the remote job continues.
