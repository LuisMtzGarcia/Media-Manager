$ErrorActionPreference='Stop'
& "$PSScriptRoot\volume.ps1" | Out-Null
$guide='D:\MediaManager\Design\After Hours\After Hours - Field Guide 1d6131b4.html'
if((Get-FileHash -LiteralPath $guide).Hash -ne '1D6131B4D046DCD0851E9692230B6E916C1FDEDFBD15DA374B573335D24A9FA3'){
    throw 'Unexpected guide version. Check docs/TESTING.md for the last verified build.'
}
Start-Process -FilePath $guide
