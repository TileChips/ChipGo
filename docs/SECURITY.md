# Security policy

This policy covers the Windows, Ubuntu, and macOS desktop releases of ChipGO v0.1.0.

## Report a vulnerability privately

Use GitHub private vulnerability reporting. If the form is unavailable, contact the maintainer through the email listed on their GitHub profile. Include the affected version and platform, a short description of the impact, and a sanitized reproduction. Keep vulnerability details, keys, and private designs out of public issues. [Private report](https://github.com/TileChips/ChipGO/security/advisories/new) · [Maintainer](https://github.com/EricYXZ)

## Local access and project data

All three platforms share the same loopback API, session ownership, and confirmation rules. Programs running as the same OS user may be able to read credential files. Treat them as sensitive local data. [Local API](en/AGENT_API.md)

| Platform | Local credential protection |
| --- | --- |
| Windows 11 x64 | Uses user-level access controls for operator credentials |
| Ubuntu 26.04 LTS Desktop x64 | Checks profile ownership and permissions and restricts API credential access |
| macOS Apple Silicon | Checks profile ownership and permissions and restricts API credential access |

ChipGO can access project files and run EDA tools. Process untrusted RTL and scripts in an isolated environment. Store model credentials in app settings or the local process environment. The configured provider receives prompts and selected context for model calls. Review RTL, local paths, credentials, and vendor logs before sharing sessions, trajectories, or reports.

The desktop profile disables the upstream DeepSeek session-log upload extension. Session history remains local and can be exported manually.
