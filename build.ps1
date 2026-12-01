# Rebuilds the holding company pages with UCM 1.3. The first build downloads the pinned
# standard library into a project-specific cache outside the source tree.
$ErrorActionPreference = 'Stop'
$cache = Join-Path ([IO.Path]::GetTempPath()) 'saber-holdings-ucm-1.3-base-7.20.0'
$codebase = Join-Path $cache 'codebase'
$baseReady = Join-Path $cache 'base-installed'
$dist = Join-Path $PSScriptRoot 'dist'
$buildId = [Guid]::NewGuid()
$pages = @('index', 'holdings', 'directory', 'apply', 'why-saber-tech', 'equity-stake', 'company-leadership', 'investment-portfolio', 'discovery')
$stages = @($pages | ForEach-Object { Join-Path $dist "$_-$buildId.tmp" })

$windowsConsole = $env:OS -eq 'Windows_NT'
if ($windowsConsole) { $previousCodePage = (chcp.com) -replace '\D', '' }
try {
    if ($windowsConsole) { chcp.com 65001 | Out-Null }
    if (!(Test-Path -LiteralPath $baseReady)) {
        [void][IO.Directory]::CreateDirectory($cache)
        $setup = Join-Path $cache 'setup.md'
        $transcript = @'
```ucm
scratch/main> lib.install @unison/base/releases/7.20.0
```
'@
        [IO.File]::WriteAllText($setup, $transcript)
        & ucm --codebase-create $codebase transcript.in-place $setup
        if ($LASTEXITCODE -ne 0) { throw 'UCM could not install the standard library.' }
        [IO.File]::WriteAllText($baseReady, '7.20.0')
    }

    [void][IO.Directory]::CreateDirectory($dist)
    & ucm --codebase $codebase run.file (Join-Path $PSScriptRoot 'Home.u') saberHoldings.export @stages
    if ($LASTEXITCODE -ne 0) { throw 'UCM failed. See its diagnostics above.' }
    foreach ($staged in $stages) {
        if (!(Test-Path -LiteralPath $staged -PathType Leaf)) { throw "UCM did not produce $staged" }
    }
    # Publish the deepest destination before its incoming link.
    for ($i = $pages.Count - 1; $i -ge 0; $i--) {
        Move-Item -LiteralPath $stages[$i] -Destination (Join-Path $dist ($pages[$i] + '.html')) -Force
    }
    Write-Output "Built $($pages -join ', ') pages in $dist"
} finally {
    if ($windowsConsole) { chcp.com $previousCodePage | Out-Null }
    foreach ($staged in $stages) {
        if (Test-Path -LiteralPath $staged) { Remove-Item -LiteralPath $staged }
    }
}
