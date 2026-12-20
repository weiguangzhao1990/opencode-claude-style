param(
    [switch]$Activate,
    [switch]$ContextMenu,
    [switch]$DiffReview,
    [switch]$TerminalSize
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$config = Join-Path $env:USERPROFILE ".config\opencode"
$themes = Join-Path $config "themes"
$plugin = Join-Path $config "plugins\claude-style-ui"
$launch = Join-Path $config "launch"

New-Item -ItemType Directory -Force -Path $themes, (Join-Path $plugin "src"), $launch | Out-Null

$themeSource = Join-Path $root "themes\claude-style.json"
$entrySource = Join-Path $root "tui.ts"
$tuiSource = Join-Path $root "src\tui.tsx"
$serverEntrySource = Join-Path $root "index.ts"
$serverSource = Join-Path $root "src\server.ts"
$storeSource = Join-Path $root "src\task-store.ts"
$launcherSource = Join-Path $root "os\windows\opencode-here.cmd"
$windowLauncherSource = Join-Path $root "os\windows\open-opencode.ps1"

foreach ($file in @($themeSource, $entrySource, $tuiSource, $serverEntrySource, $serverSource, $storeSource, $launcherSource, $windowLauncherSource)) {
    if (-not (Test-Path $file)) { throw "Missing file: $file" }
}

Copy-Item $themeSource (Join-Path $themes "claude-style.json") -Force
Copy-Item $entrySource (Join-Path $plugin "tui.ts") -Force
Copy-Item $tuiSource (Join-Path $plugin "src\tui.tsx") -Force
Copy-Item $serverEntrySource (Join-Path $plugin "index.ts") -Force
Copy-Item $serverSource (Join-Path $plugin "src\server.ts") -Force
Copy-Item $storeSource (Join-Path $plugin "src\task-store.ts") -Force
Copy-Item $launcherSource (Join-Path $launch "opencode-here.cmd") -Force
Copy-Item $windowLauncherSource (Join-Path $launch "open-opencode.ps1") -Force

Write-Host "Installed theme:  $(Join-Path $themes 'claude-style.json')"
Write-Host "Installed plugin: $plugin"

if ($Activate) {
    $cliPath = Join-Path $config "cli.json"
    if (Test-Path $cliPath) {
        $backup = "$cliPath.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
        Copy-Item $cliPath $backup
        Write-Host "Backed up cli.json to $backup"
        $existing = Get-Content $cliPath -Raw | ConvertFrom-Json
    } else {
        $existing = [pscustomobject]@{}
    }

    $ordered = [ordered]@{}
    foreach ($property in $existing.PSObject.Properties) {
        $ordered[$property.Name] = $property.Value
    }
    $ordered["theme"] = [ordered]@{ name = "claude-style"; mode = "dark" }

    $keybinds = [ordered]@{}
    if ($existing.PSObject.Properties.Name -contains "keybinds" -and $existing.keybinds) {
        foreach ($property in $existing.keybinds.PSObject.Properties) {
            $keybinds[$property.Name] = $property.Value
        }
    }
    if (-not $keybinds.Contains("claude-style.diff.open")) {
        $keybinds["claude-style.diff.open"] = "ctrl+shift+o"
    }
    if (-not $keybinds.Contains("session.sidebar.toggle")) {
        $keybinds["session.sidebar.toggle"] = @("<leader>b", "ctrl+shift+b")
    }
    $ordered["keybinds"] = $keybinds

    $diffs = [ordered]@{}
    if ($existing.PSObject.Properties.Name -contains "diffs" -and $existing.diffs) {
        foreach ($property in $existing.diffs.PSObject.Properties) {
            $diffs[$property.Name] = $property.Value
        }
    }
    if (-not $diffs.Contains("source")) {
        $diffs["source"] = "turn"
    }
    $ordered["diffs"] = $diffs

    # Hide the host's built-in Context block at the top of the sidebar; the
    # plugin's footer shows only the Review changes row (no token/cost lines).
    $plugins = [System.Collections.Generic.List[object]]::new()
    if ($existing.PSObject.Properties.Name -contains "plugins" -and $existing.plugins) {
        foreach ($entry in @($existing.plugins)) { $plugins.Add($entry) }
    }
    $hasContextDisable = $false
    foreach ($entry in $plugins) {
        if ($entry -is [string] -and $entry -eq "-opencode.sidebar.context") { $hasContextDisable = $true }
    }
    if (-not $hasContextDisable) { $plugins.Add("-opencode.sidebar.context") }
    $ordered["plugins"] = [object[]]$plugins.ToArray()

    $json = $ordered | ConvertTo-Json -Depth 30
    [System.IO.File]::WriteAllText($cliPath, $json + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
    Write-Host "Selected theme in $cliPath"
}

if ($ContextMenu) {
    & (Join-Path $root "os\windows\install-context-menu.ps1") -Launcher (Join-Path $launch "opencode-here.cmd")
}

if ($DiffReview) {
    $vendor = Join-Path $root "vendor\opencode-diff-review"
    if (Test-Path (Join-Path $vendor "package.json")) {
        $target = Join-Path $config "plugins\opencode-diff-review"
        New-Item -ItemType Directory -Force -Path $target | Out-Null
        Copy-Item (Join-Path $vendor "*") $target -Recurse -Force
        Write-Host "Installed opencode-diff-review: $target"
    } else {
        try {
            & opencode plugin add opencode-diff-review
        } catch {
            Write-Warning "Could not run 'opencode plugin add opencode-diff-review'. Install it manually from the README."
        }
    }
}

if ($TerminalSize) {
    & (Join-Path $root "os\windows\set-terminal-size.ps1")
}

Write-Host ""
Write-Host "Theme: claude-style (dark). Review changes: Ctrl+Shift+O (built-in viewer when session.diff() has data)."
Write-Host "Sidebar: opens by default; toggle with Ctrl+Shift+B or Ctrl+X B."
Write-Host "Context: host Context block disabled by -Activate; sidebar footer shows only Review changes."
Write-Host "Window: defaults to 170x48 and the launcher centers it on screen."
