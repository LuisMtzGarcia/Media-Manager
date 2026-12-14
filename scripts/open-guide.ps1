param([switch]$Motion)
$ErrorActionPreference='Stop'
& "$PSScriptRoot\volume.ps1" | Out-Null
if ($Motion) {
    $guide='D:\MediaManager\Design\After Hours\After Hours - Motion 78cb730f.html'
    $expected='78CB730F624CACA8DC470E0EB3F7613D8182C4BA6BEDE1EB8D8DC3C580E55BF1'
} else {
    $guide='D:\MediaManager\Design\After Hours\After Hours - Field Guide 6d04b5fb.html'
    $expected='6D04B5FB29FF7953FD108A5549EAD77237C0F1780CE7FAB5DD7BF878C0D01F50'
}
if ((Get-FileHash -LiteralPath $guide).Hash -ne $expected) {
    throw 'Unexpected After Hours version. Check docs/TESTING.md for the last verified build.'
}
Start-Process -FilePath $guide
