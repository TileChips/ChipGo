$ErrorActionPreference = 'Stop'

if ($env:OS -ne 'Windows_NT' -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {
    throw 'ChipGO requires Windows 11 x64. Use the 64-bit PowerShell.'
}
$os = Get-CimInstance -ClassName Win32_OperatingSystem
if ($os.ProductType -ne 1 -or [int]$os.BuildNumber -lt 22000) {
    throw 'ChipGO requires Windows 11 x64.'
}
$directory = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('ChipGO-' + [guid]::NewGuid().ToString('N')))
$helper = Join-Path $directory.FullName 'download-stable.mjs'
$package = $null
try {
    Write-Host 'Preparing the ChipGO installer...'
    Invoke-WebRequest -UseBasicParsing -Uri 'https://raw.githubusercontent.com/TileChips/ChipGO/20bc4908c9dbb89917575149ee98def3df18f6b4/desktop/scripts/download-stable.mjs' -OutFile $helper
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $helper).Hash -ne 'd06fc52d3f84f75c49c33ba15504d1c68e3d28376dfe0438a112bc0560122d7c') { throw 'Installer helper checksum mismatch.' }
    $node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue
    if ($node) {
        & $node.Source -e 'process.exit(Number(process.versions.node.split(".")[0]) < 22 ? 1 : 0)'
        if ($LASTEXITCODE -ne 0) { $node = $null }
    }
    if ($node) {
        $nodePath = $node.Source
    } else {
        Write-Host 'Downloading the temporary Node.js runtime...'
        $archive = Join-Path $directory.FullName 'node.zip'
        Invoke-WebRequest -UseBasicParsing -Uri 'https://nodejs.org/dist/v22.23.2/node-v22.23.2-win-x64.zip' -OutFile $archive
        if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne '1177b4137ba5adaa56354ae40f1080c7450e8ae09cecb47da459d1c52ac99f97') {
            throw 'Node.js bootstrap checksum verification failed.'
        }
        Expand-Archive -LiteralPath $archive -DestinationPath $directory.FullName
        $nodePath = Join-Path $directory.FullName 'node-v22.23.2-win-x64\node.exe'
    }
    $name = & $nodePath $helper windows-x64 $directory.FullName
    if ($LASTEXITCODE -ne 0 -or $name -cnotmatch '^ChipGO-[0-9]+\.[0-9]+\.[0-9]+-windows-x64-online\.exe$') {
        throw 'Could not verify and download the Windows installer.'
    }
    $package = Join-Path $directory.FullName $name
    Write-Host "Verified $name (signed manifest and SHA-256)."
    Write-Progress -Activity 'Installing ChipGO' -Status 'Running the Windows installer' -PercentComplete -1
    try {
        $setup = Start-Process -FilePath $package -ArgumentList '/S' -Wait -PassThru
    } finally {
        Write-Progress -Activity 'Installing ChipGO' -Completed
    }
    if ($setup.ExitCode -ne 0) { throw "The installer exited with code $($setup.ExitCode)." }
    Write-Host 'Open ChipGO from the Start menu to set up the EDA tools and PDKs.'
} finally {
    Remove-Item -LiteralPath $directory.FullName -Recurse -Force
}
