param(
    [Parameter(Mandatory = $true)]
    [string]$Launcher
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $Launcher)) {
    throw "Launcher not found: $Launcher"
}

function Set-OpenCodeMenu {
    param(
        [string]$Key,
        [string]$Argument
    )

    $commandKey = Join-Path $Key "command"
    New-Item -Path $commandKey -Force | Out-Null
    Set-ItemProperty -Path $Key -Name "(Default)" -Value "Open in OpenCode"
    Set-ItemProperty -Path $Key -Name "Position" -Value "top"

    # cmd.exe strips the outer pair; the launcher and the selected path stay quoted.
    $command = "`"$env:ComSpec`" /c `"`"$Launcher`" `"$Argument`"`""
    Set-ItemProperty -Path $commandKey -Name "(Default)" -Value $command
}

Set-OpenCodeMenu -Key "HKCU:\Software\Classes\*\shell\OpenCode" -Argument "%1"
Set-OpenCodeMenu -Key "HKCU:\Software\Classes\Directory\shell\OpenCode" -Argument "%V"
Set-OpenCodeMenu -Key "HKCU:\Software\Classes\Directory\Background\shell\OpenCode" -Argument "%V"

Write-Host "Explorer context menu installed."
Write-Host "Remove it later with the three Remove-Item commands in the README."
