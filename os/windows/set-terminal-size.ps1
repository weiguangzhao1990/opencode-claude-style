param(
    [int]$Columns = 170,
    [int]$Rows = 48
)

$ErrorActionPreference = "Stop"

$paths = @(
    (Join-Path $env:LOCALAPPDATA "Packages\Microsoft.WindowsTerminal_8wekyb3d8bbwe\LocalState\settings.json"),
    (Join-Path $env:LOCALAPPDATA "Microsoft\Windows Terminal\settings.json")
)

$path = $paths | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $path) {
    throw "Windows Terminal settings.json not found. Set initialCols and initialRows in your terminal profile manually."
}

$backup = "$path.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
Copy-Item $path $backup
Write-Host "Backed up Windows Terminal settings to $backup"

$settings = Get-Content $path -Raw | ConvertFrom-Json

if (-not $settings.PSObject.Properties.Name.Contains("profiles")) {
    $settings | Add-Member -NotePropertyName profiles -NotePropertyValue ([pscustomobject]@{})
}
if (-not $settings.profiles.PSObject.Properties.Name.Contains("defaults")) {
    $settings.profiles | Add-Member -NotePropertyName defaults -NotePropertyValue ([pscustomobject]@{})
}

$defaults = $settings.profiles.defaults
$defaults | Add-Member -NotePropertyName initialCols -NotePropertyValue $Columns -Force
$defaults | Add-Member -NotePropertyName initialRows -NotePropertyValue $Rows -Force

$json = $settings | ConvertTo-Json -Depth 40
[System.IO.File]::WriteAllText($path, $json + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))

Write-Host "Windows Terminal defaults: ${Columns} columns x ${Rows} rows."
Write-Host "Open a new terminal window for the size to take effect."
