[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$BundleRoot,
  [switch]$BooksOnly
)
$ErrorActionPreference = "Stop"
$checkout = (Resolve-Path -LiteralPath "$PSScriptRoot/..").Path
$origCwd = (Get-Location).Path
$origPath = $env:Path
$origTemp = $env:TEMP; $origTmp = $env:TMP; $origSup = $env:MM_SUPERVISION_TOOLS
$tempDir = $null; $exitCode = 0
try {
  $BundleRoot = (Resolve-Path -LiteralPath $BundleRoot).Path
  $pwsh = Join-Path $BundleRoot ".tools/pwsh/pwsh.exe"
  $volumeScript = Join-Path $BundleRoot "scripts/volume.ps1"
  $nodeExe = Join-Path $BundleRoot ".tools/node-v24.24.0-win-x64/node.exe"
  $toolsDir = Join-Path $BundleRoot ".tools"
  foreach ($p in @($pwsh, $volumeScript, $nodeExe)) { if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { throw "Missing bundle item: $p" } }
  Set-Location -LiteralPath $checkout
  $env:Path = "$toolsDir/pwsh;$toolsDir/node-v24.24.0-win-x64;$toolsDir/node_modules/.bin;$toolsDir/pgsql/bin;$origPath"
  $out = & $pwsh -NoProfile -NonInteractive -File $volumeScript 2>&1
  if ($LASTEXITCODE -ne 0) { throw "volume.ps1 failed: $LASTEXITCODE" }
  if (($out | Out-String) -notmatch '(?m)^OK\s*$') { throw "volume.ps1 did not report OK" }

  $processing = "D:\MediaManager\Processing"
  $item = Get-Item -LiteralPath $processing -Force -ErrorAction Stop
  if (-not $item.PSIsContainer -or $item.LinkType -or
      ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
      $item.FullName -ne $processing) { throw "Processing must be a real, non-link folder" }
  $drive = Get-PSDrive -Name D -ErrorAction Stop
  if ($drive.Free -le 20GB) { throw "Processing free space <=20GiB" }
  $ownedName = [guid]::NewGuid().ToString()
  $tempDir = (New-Item -ItemType Directory -Path (Join-Path $processing $ownedName) -ErrorAction Stop).FullName
  $env:TEMP = $tempDir; $env:TMP = $tempDir; $env:MM_SUPERVISION_TOOLS = $toolsDir
  $actual = & $nodeExe -p "require('node:os').tmpdir()"
  if ($LASTEXITCODE -ne 0 -or [string]$actual -ne [string]$tempDir) { throw "os.tmpdir() mismatch: $actual != $tempDir" }

  $all = @(Get-ChildItem -LiteralPath (Join-Path $checkout "dist/tests") -Filter "*.test.js" -File | Sort-Object Name)
  if (-not $all.Count) { throw "No dist/tests/*.test.js found" }
  $mediaStems = @("book-acquisition", "book-normalize", "comic-series-acquisition", "manga-quality-integration", "intake-collection-extras", "series-art")
  $media = @(); $other = @()
  foreach ($f in $all) {
    $stem = $f.BaseName -replace '\.test$', ''
    if ($mediaStems -contains $stem) { $media += $f } else { $other += $f }
  }
  $groups = @()
  if ($BooksOnly) {
    $books = @($all | Where-Object { $_.Name -in @("book-acquisition.test.js", "book-monitor.test.js") } | Sort-Object Name)
    if ($books.Count -ne 2) { throw "BooksOnly requires exactly book-acquisition.test.js and book-monitor.test.js" }
    $groups += ,$books
  } else {
    if ($media.Count -ne $mediaStems.Count) { throw "Missing compiled media tests, rebuild first" }
    if (-not $other.Count) { throw "Empty other group" }
    $groups += ,$media; $groups += ,$other
  }
  for ($i = 0; $i -lt $groups.Count; $i++) {
    # The first group writes synthetic media. The second needs NTFS for junction tests.
    if ($i -gt 0) { $env:TEMP = $origTemp; $env:TMP = $origTmp }
    $group = $groups[$i]
    $paths = @($group | ForEach-Object { $_.FullName })
    & $nodeExe --test --test-reporter=tap --test-concurrency=2 @paths
    if ($LASTEXITCODE -ne 0 -and $exitCode -eq 0) { $exitCode = $LASTEXITCODE }
  }
  if ($exitCode -eq 0 -and $Groups.Count -eq 0) { throw "No groups ran" }
} catch {
  if ($exitCode -eq 0) { $exitCode = 1 }
  Write-Error $_
} finally {
  $env:TEMP = $origTemp; $env:TMP = $origTmp; $env:MM_SUPERVISION_TOOLS = $origSup
  $env:Path = $origPath
  Set-Location -LiteralPath $origCwd
  if ($tempDir) {
    $verified = & $pwsh -NoProfile -NonInteractive -File $volumeScript 2>&1
    if ($LASTEXITCODE -ne 0 -or ($verified | Out-String) -notmatch '(?m)^OK\s*$') {
      throw "Volume verification failed before fixture cleanup"
    }
    $owned = Get-Item -LiteralPath $tempDir -Force
    if (-not $owned.PSIsContainer -or $owned.Parent.FullName -ne $processing -or
        $owned.Name -ne $ownedName -or ($owned.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        ($owned.Parent.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        (Get-ChildItem -LiteralPath $tempDir -Force)) {
      throw "Fixture directory retained because it is unsafe or nonempty"
    }
    [IO.Directory]::Delete($owned.FullName, $false)
  }
}
if ($exitCode -ne 0) { exit $exitCode }
