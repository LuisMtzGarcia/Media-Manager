$ErrorActionPreference='Stop'
& "$PSScriptRoot\volume.ps1" | Out-Null
$guide='D:\MediaManager\Design\After Hours\After Hours - Field Guide 6d04b5fb.html'
if((Get-FileHash -LiteralPath $guide).Hash -ne '6D04B5FB29FF7953FD108A5549EAD77237C0F1780CE7FAB5DD7BF878C0D01F50'){
    throw 'Unexpected guide version. Check docs/TESTING.md for the last verified build.'
}
Start-Process -FilePath $guide
