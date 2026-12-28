[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
$version='v24.24.0'
$base="https://nodejs.org/dist/$version"
$name="node-$version-win-x64"
New-Item -ItemType Directory .tools -Force | Out-Null
if (!(Test-Path ".tools\$name\node.exe")) {
    Invoke-WebRequest "$base/$name.zip" -OutFile ".tools\$name.zip"
    $hash=(Get-FileHash ".tools\$name.zip").Hash.ToLower()
    if(!((Invoke-RestMethod "$base/SHASUMS256.txt") -split "\r?\n" -contains "$hash  $name.zip")) { throw 'Node checksum failed' }
    tar.exe -xf ".tools\$name.zip" -C .tools
    if($LASTEXITCODE){throw 'Node extraction failed'}
}
. "$PSScriptRoot\env.ps1"
node --version
npm.cmd install --prefix .tools --no-save --ignore-scripts --no-audit pnpm@10
if($LASTEXITCODE){throw 'pnpm installation failed'}
pnpm.cmd --version
