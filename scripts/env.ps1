[CmdletBinding()]
param()
$tools=(Resolve-Path "$PSScriptRoot\..\.tools").Path
if(!(Test-Path "$tools\node-v24.24.0-win-x64\node.exe")){throw 'Run scripts/bootstrap.ps1 first'}
$env:Path="$tools\node-v24.24.0-win-x64;$tools\node_modules\.bin;$tools\pgsql\bin;$env:Path"
if(Test-Path -LiteralPath "$tools\pwsh\pwsh.exe"){$env:Path="$tools\pwsh;$env:Path"}
