const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

const credentials = ['token', 'approval-token', 'operator-token'];

function protectWindowsApiDirectory(directory) {
  directory = path.resolve(directory);
  for (const name of credentials) {
    const stat = fs.lstatSync(path.join(directory, name), {throwIfNoEntry:false});
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('Unsafe local API credential file');
  }
  const input = Buffer.from(JSON.stringify({directory, credentials}), 'utf16le').toString('base64');
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$data = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${input}')) | ConvertFrom-Json
$directory = $data.directory
$profileRoot = [Environment]::GetFolderPath('UserProfile').TrimEnd('\')
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$local = @($me, 'S-1-5-18', 'S-1-5-32-544') | Select-Object -Unique
$trustedOwners = $local + 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
$sidType = [Security.Principal.SecurityIdentifier]
$writeBoundary = [int]([Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor [Security.AccessControl.FileSystemRights]::ChangePermissions -bor [Security.AccessControl.FileSystemRights]::TakeOwnership) -bor 0x10000000
function Check-Path($item) {
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Local API path contains a reparse point' }
  $acl = if ($item.PSIsContainer) { [IO.Directory]::GetAccessControl($item.FullName) } else { [IO.File]::GetAccessControl($item.FullName) }
  if ($acl.GetOwner($sidType).Value -notin $trustedOwners) { throw 'Untrusted local API path owner' }
  return $acl
}
function Has-ForeignAccess($acl, [int]$mask, [switch]$parent) {
  foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
    # Windows adds capability ACEs to the current account's AppData ancestors.
    if ($parent -and $rule.IdentityReference.Value.StartsWith('S-1-15-3-')) { continue }
    if ($rule.IdentityReference.Value -notin $local -and $rule.AccessControlType -eq 'Allow' -and
        -not ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
        ([int]$rule.FileSystemRights -band $mask)) { return $true }
  }
  return $false
}
function Set-PrivateAcl($target, $acl, $inheritance) {
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($rule in $acl.GetAccessRules($true, $false, $sidType)) { $acl.RemoveAccessRuleSpecific($rule) }
  foreach ($identity in $local) {
    $rule = [Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($identity), 'FullControl', $inheritance, 'None', 'Allow')
    $acl.AddAccessRule($rule)
  }
  if ($acl -is [Security.AccessControl.DirectorySecurity]) { [IO.Directory]::SetAccessControl($target, $acl) }
  else { [IO.File]::SetAccessControl($target, $acl) }
  if (Has-ForeignAccess (Check-Path (Get-Item -LiteralPath $target -Force)) -1) { throw 'Local API ACL could not be secured' }
}
$item = Get-Item -LiteralPath $directory -Force
if (!$item.PSIsContainer) { throw 'Local API directory is invalid' }
for ($parent = $item.Parent; $null -ne $parent; $parent = $parent.Parent) {
  $inProfile = $parent.FullName -ieq $profileRoot -or $parent.FullName.StartsWith($profileRoot + '\', [StringComparison]::OrdinalIgnoreCase)
  if (Has-ForeignAccess (Check-Path $parent) $writeBoundary -parent:$inProfile) { throw 'A parent can be replaced by another Windows account' }
}
$acl = Check-Path $item
$rotate = $false
if (!$acl.AreAccessRulesProtected -or (Has-ForeignAccess $acl -1)) {
  Set-PrivateAcl $directory $acl 'ContainerInherit, ObjectInherit'
  $rotate = $true
}
foreach ($name in $data.credentials) {
  $file = Join-Path $directory $name
  if (!(Test-Path -LiteralPath $file)) { continue }
  $acl = Check-Path (Get-Item -LiteralPath $file -Force)
  if (Has-ForeignAccess $acl -1) {
    Set-PrivateAcl $file $acl 'None'
    $rotate = $true
  }
}
if ($rotate) { 'rotate' } else { 'secure' }
`;
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const verb = execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      {encoding:'utf8', windowsHide:true, timeout:15000, stdio:['ignore','pipe','pipe']}).trim();
    if (verb === 'rotate' || verb === 'secure') return verb === 'rotate';
  } catch (cause) {
    const diagnostic = new Error(cause.stderr?.match(/<S S="Error">([^<]+)/)?.[1] || cause.code || 'Windows ACL validation failed');
    throw Error('Could not secure the local API credential directory', {cause:diagnostic});
  }
  throw Error('Could not verify local API credential permissions');
}

module.exports = {credentials, protectWindowsApiDirectory};
