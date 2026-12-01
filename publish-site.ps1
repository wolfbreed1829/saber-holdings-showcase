# Publish the built public site. The GitHub Pages demo has its own deployment.
$ErrorActionPreference = 'Stop'
$dist = Join-Path $PSScriptRoot 'dist'
if (!(Test-Path -LiteralPath (Join-Path $dist 'discovery.html'))) {
    throw 'Build the public pages before publishing.'
}
$priorToken = $env:SWA_CLI_DEPLOYMENT_TOKEN
try {
    $env:SWA_CLI_DEPLOYMENT_TOKEN = az staticwebapp secrets list --resource-group Saber1 --name saber-holdings-production --query properties.apiKey --output tsv --only-show-errors
    if ($LASTEXITCODE -ne 0 -or !$env:SWA_CLI_DEPLOYMENT_TOKEN) { throw 'Azure deployment credentials unavailable.' }
    npx.cmd --yes @azure/static-web-apps-cli@2.1.0 deploy $dist --env production --no-use-keychain
    if ($LASTEXITCODE -ne 0) { throw 'Azure Static Web Apps deployment failed.' }
} finally {
    $env:SWA_CLI_DEPLOYMENT_TOKEN = $priorToken
}
