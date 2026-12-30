# Remote execution over SSH

Use one Linux account on the execution host. Configure an OpenSSH alias on the computer running ChipGO and verify the host key. The local account needs `ssh` and `sftp`. Check that `ssh -o BatchMode=yes eda-cloud true` succeeds without interaction, replacing `eda-cloud` with your alias.

## Built-in ORFS flows

1. Provision Python 3.11+, Docker and the pinned EDA image on the server. For Ubuntu Server, see the [deployment script](../../toolchain/cloud/README.en.md). Give the execution account a private, writable directory.
2. In the Workbench environment check, select the SSH server, enter the alias and absolute path (for example `/srv/eda/chipgo`), test and save. You can also name the host in chat. If the directory is omitted, ChipGO uses the saved path or `chipgo` under the remote home.
3. Verify the target at confirmation. Switching targets affects new tasks. Moving an existing task requires confirmation of the new execution settings.

All seven stages, independent DRC, applicable native LVS and power analysis run remotely. With a workload, ChipGO measures gate-level activity. A native physical project without a workload uses a vectorless estimate. ChipGO uploads the frozen inputs, syncs status, metrics and checkpoint indices, and fetches registered final deliverables after acceptance. Fetch intermediate databases, full logs and waveforms through **Flow → SSH remote files** or `eda_ssh_evidence`. Interrupted transfers can resume. ChipGO checks the size and SHA-256 of downloaded files.

Within one local runtime, jobs using the same SSH alias share two SFTP transfer slots. ChipGO prefetches one layout preview at a time. Transfers use separate connections with the configured authentication and host key checks, leaving SSH available for status and cancellation.

For submitted built-in ORFS operations, the local bridge retries SSH timeouts with backoff. Remote tool deadlines still apply. If a submission reply is lost, ChipGO checks the original request key first. Once the receipt arrives, only file synchronization is retried. If the bridge exits unexpectedly, the owning session can call `eda_recover({run,resume:true})` automatically for an eligible, confirmed, model-supervised task. Recovery follows the original request. Pauses, cancellations and pending approvals block automatic progress. Resolve authentication or host key errors before reconnecting. Use `eda_status` and `eda_operation` to check the stage and receipt.

On shared hosts, set per-job limits in `resource-policy.json` in the remote workspace, for example `{"maxCpus":16,"reservedMemoryMiB":4096}`.

## Custom site toolchains

Custom flows run directly on the selected host. Provision Python, OpenSSH SFTP and the registered tools on the server. The stages and verifier share a run directory.

### Connect and register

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

## Execution, reports and recovery

See the adapter guide for stage probes, repair parameters, ROM inputs, and failure receipts. [Adapter diagnostics and recovery](FLOW_ADAPTERS.md#diagnostics)

Use `eda_flow_profiles` to inspect target IDs, versions, and artifact formats. After confirmation, use `eda_preflight` and advance with `eda_begin`, `eda_review`, and `eda_advance`. Use `eda_resources` to read server memory. The adapter's `inputDir`, `inputManifest`, `inputs`, and `outputDir` contain server paths.

ChipGO saves the input lock before uploading. The server unpacks inputs into a temporary directory and checks their hashes before use. Steps exchange native databases on the server. They return `result.json`, execution and preflight logs, and reports referenced by metrics or acceptance. The independent verifier declares downloadable roles in `inputs`, including layout, netlist, constraints, and parasitics. It reads the delivery files on the server. The local acceptance step checks downloaded files, report hashes, timing corners, and the frozen contract. [Adapter protocol](FLOW_ADAPTERS.md)

`eda_status({run})` returns `remoteExecution` with the target, stage, adapter, job ID, and latest server status. The local worker reconnects after a disconnect. After a restart, use `eda_recover({run,resume:true})` on the original run to reconnect to a reviewed and started stage and keep collecting results from the same attempt. Keep the original account, host trust, and workspace available. The remote monitor enforces the deadline even when the local computer is off.

`eda_cancel({run})` records the request to stop. While disconnected, the workbench shows that it is waiting for the server. After reconnecting, the monitor that owns the job lock stops the process group and writes a receipt. If the job was moved or the monitor disappeared without a final receipt, check the server records by job ID. The administrator manages retention for checkpoints and audits. The transport supports direct execution on one server. Scheduler submission needs a separate integration.
