param([Parameter(ValueFromRemainingArguments=$true)][string[]]$DemoArgs)
$ErrorActionPreference = 'Stop'
$runner = (wsl.exe -d Ubuntu -- wslpath -a -u ((Join-Path $PSScriptRoot 'run.py') -replace '\\','/')).Trim()
if ($LASTEXITCODE -ne 0) { throw 'Could not resolve WSL runner path' }
if ($env:DEEPSEEK_API_KEY) {
    $items = @($env:WSLENV -split ':' | Where-Object { $_ -and $_ -notmatch '^DEEPSEEK_API_KEY(/|$)' })
    $env:WSLENV = (($items + 'DEEPSEEK_API_KEY/u') -join ':')
}
& wsl.exe -d Ubuntu -- python3 $runner @DemoArgs
exit $LASTEXITCODE
