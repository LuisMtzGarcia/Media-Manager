param([switch]$Motion, [switch]$Store)
$ErrorActionPreference='Stop'
& "$PSScriptRoot\volume.ps1" | Out-Null
if ($Store) {
    $guide='D:\MediaManager\Design\After Hours\After Hours - Aisles eca7ad91.html'
    $expected='ECA7AD9192FD2D65CA2C0D6DA9E995B3E393BF3A1E27A18E2BE3E4ED65FF01B7'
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
