# Thin front end: scripts/readiness.cjs owns all PG lifecycle. Prefers an
# explicitly supplied -ToolsRoot, then this checkout's local .tools; no master
# env script, no cwd dependence, no shared state.
[CmdletBinding()]
param([string]$ToolsRoot, [switch]$Keep, [string[]]$Tests)
$ErrorActionPreference = "Stop"
$root = (Resolve-Path "$PSScriptRoot/..").Path
if (-not $ToolsRoot) {
  $local = Join-Path $root ".tools"
  if (Test-Path -LiteralPath "$local/pgsql/bin/initdb.exe" -PathType Leaf) { $ToolsRoot = $local }
}
if (-not $ToolsRoot -or -not (Test-Path -LiteralPath "$ToolsRoot/pgsql/bin/initdb.exe" -PathType Leaf)) { throw "Pass -ToolsRoot with bundled .tools (pgsql/bin/initdb.exe)" }
$allowed = @("dist/tests/search.live.js", "dist/tests/telegram.persistence.isolated.js", "dist/tests/request.live.js", "dist/tests/comic-intake.isolated.js", "dist/tests/comic-intake-auto.isolated.js", "dist/tests/comic-intake-auto-2.isolated.js", "dist/tests/comic-share-proof.isolated.js", "dist/tests/web-chat.isolated.js", "dist/tests/media-choice.isolated.js", "dist/tests/import-move.isolated.js", "dist/tests/manga-edition-flow.isolated.js", "dist/tests/request-messages.isolated.js", "dist/tests/request-messages-fixes.isolated.js", "dist/tests/comic-annual-flow.isolated.js", "dist/tests/opm-webcomic.isolated.js", "dist/tests/publication-42p18.isolated.js", "dist/tests/movie-discovery.isolated.js", "dist/tests/collection-commands.isolated.js", "dist/tests/quality-first.isolated.js", "dist/tests/staging.isolated.js", "dist/tests/book-acquisition.isolated.js", "dist/tests/book-monitor.isolated.js", "dist/tests/post-transfer.isolated.js", "dist/tests/pipeline-manga-anime.isolated.js", "dist/tests/comic-series-acquisition.isolated.js", "dist/tests/discovery-alerts.isolated.js", "dist/tests/discovery.isolated.js", "dist/tests/intake-collection-extras.isolated.js", "dist/tests/movie-request.isolated.js", "dist/tests/placeholders.isolated.js", "dist/tests/retry.isolated.js", "dist/tests/book-discovery.isolated.js", "dist/tests/book-catalog.isolated.js", "dist/tests/acquire.isolated.js", "dist/tests/controls.isolated.js", "dist/tests/dv-jobs.isolated.js", "dist/tests/scheduling.isolated.js", "dist/tests/seeder-gate.isolated.js")
if ($Tests -and ($Tests | Where-Object { $_ -notin $allowed }).Count) { throw "Only allowlisted isolated tests may run" }
$ToolsRoot = (Resolve-Path -LiteralPath $ToolsRoot).Path
$nodeExe = Join-Path $ToolsRoot "node-v24.24.0-win-x64/node.exe"
if (-not (Test-Path -LiteralPath $nodeExe -PathType Leaf)) { throw "Bundled node.exe not found" }
$readiness = Join-Path $PSScriptRoot "readiness.cjs"
$argsList = @($readiness, "--tools", $ToolsRoot)
if ($Keep) { $argsList += "--keep" }
if ($Tests) { $argsList += @("--tests", ($Tests -join ",")) }
& $nodeExe @argsList
if ($LASTEXITCODE) { throw "readiness failed: $LASTEXITCODE" }
