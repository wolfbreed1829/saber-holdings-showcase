# Package the booking service independently of the static GitHub Pages site.
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$archive = Join-Path ([System.IO.Path]::GetTempPath()) ('saber-discovery-' + [Guid]::NewGuid() + '.zip')
$entries = @(
    'dist/discovery-schedule.mjs',
    'dist/discovery-contact.mjs',
    'scheduler/server.mjs',
    'scheduler/applicant-tracking.mjs',
    'scheduler/analytics.mjs',
    'scheduler/executive-planning.mjs',
    'scheduler/milestones.mjs',
    'scheduler/admin/conversion.html',
    'scheduler/admin/conversion.css',
    'scheduler/admin/conversion.mjs',
    'scheduler/admin/planning.html',
    'scheduler/admin/planning-opportunity.html',
    'scheduler/admin/planning.css',
    'scheduler/admin/planning.mjs',
    'scheduler/admin/index.html',
    'scheduler/admin/dashboard.css',
    'scheduler/admin/dashboard.mjs',
    'scheduler/admin/applicants.html',
    'scheduler/admin/applicants.mjs',
    'scheduler/admin/calls.html',
    'scheduler/admin/admin.css',
    'scheduler/admin/admin.mjs'
)
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
try {
    $zip = [System.IO.Compression.ZipFile]::Open($archive, 'Create')
    try {
        foreach ($entry in $entries) {
            [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, (Join-Path $repoRoot $entry), $entry)
        }
    } finally { $zip.Dispose() }
    az webapp deploy --resource-group rg-saber-holdings-discovery --name saber-holdings-discovery --type zip --src-path $archive --track-status false --only-show-errors --output none
    if ($LASTEXITCODE -ne 0) { throw 'Azure scheduler deployment failed.' }
} finally {
    if ([System.IO.File]::Exists($archive)) { [System.IO.File]::Delete($archive) }
}
