param([switch]$Motion, [switch]$Store)
$ErrorActionPreference='Stop'
& "$PSScriptRoot\volume.ps1" | Out-Null
if ($Store) {
    $guide='D:\MediaManager\Design\After Hours\After Hours - Aisles 0d7dc2fe.html'
    $expected='0D7DC2FE9C849E2E629A3487F0821974F4C174283406D1CA95FB65B1078EF36F'
} elseif ($Motion) {
    $guide='D:\MediaManager\Design\After Hours\After Hours - Motion 78cb730f.html'
    $expected='78CB730F624CACA8DC470E0EB3F7613D8182C4BA6BEDE1EB8D8DC3C580E55BF1'
} else {
    $guide='D:\MediaManager\Design\After Hours\After Hours - Field Guide 1aa276f4.html'
    $expected='1AA276F436D176E86A9ECE3C19DED962F423D4F367C32720F9976DEDEF8817D8'
}
if ((Get-FileHash -LiteralPath $guide).Hash -ne $expected) {
    throw 'Unexpected After Hours version. Check docs/TESTING.md for the last verified build.'
}
Start-Process -FilePath $guide
