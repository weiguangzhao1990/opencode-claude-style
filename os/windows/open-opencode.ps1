param(
    [string]$Target = $env:OPENCODE_LAUNCH_TARGET
)

$ErrorActionPreference = "SilentlyContinue"

if (-not $Target) { $Target = (Get-Location).Path }

function Resolve-TargetDirectory([string]$path) {
    if (Test-Path -LiteralPath $path -PathType Container) {
        return (Resolve-Path -LiteralPath $path).Path
    }
    if (Test-Path -LiteralPath $path -PathType Leaf) {
        return (Split-Path -Parent (Resolve-Path -LiteralPath $path).Path)
    }
    $parent = Split-Path -Parent $path
    if ($parent -and (Test-Path -LiteralPath $parent -PathType Container)) {
        return (Resolve-Path -LiteralPath $parent).Path
    }
    if ($path) { return $path }
    return (Get-Location).Path
}

$dir = Resolve-TargetDirectory $Target

Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class OpenCodeWindow
{
    public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);

    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);

    [DllImport("user32.dll")]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    public static List<IntPtr> Windows(string[] classes)
    {
        var wanted = new HashSet<string>(classes);
        var list = new List<IntPtr>();
        EnumWindows((h, l) =>
        {
            if (!IsWindowVisible(h)) return true;
            var sb = new StringBuilder(256);
            GetClassName(h, sb, 256);
            if (wanted.Contains(sb.ToString())) list.Add(h);
            return true;
        }, IntPtr.Zero);
        return list;
    }
}
"@

$windowClasses = @("CASCADIA_HOSTING_WINDOW_CLASS", "ConsoleWindowClass")

function Get-LauncherWindows {
    return @([OpenCodeWindow]::Windows($windowClasses))
}

function Move-ToCenter([IntPtr]$hwnd) {
    $rect = New-Object OpenCodeWindow+RECT
    if (-not [OpenCodeWindow]::GetWindowRect($hwnd, [ref]$rect)) { return }
    $width = $rect.Right - $rect.Left
    $height = $rect.Bottom - $rect.Top
    if ($width -le 0 -or $height -le 0) { return }

    $screen = [System.Windows.Forms.Screen]::FromHandle($hwnd)
    $area = $screen.WorkingArea

    $targetWidth = [Math]::Min($width, $area.Width)
    $targetHeight = [Math]::Min($height, $area.Height)
    $x = $area.Left + [int](($area.Width - $targetWidth) / 2)
    $y = $area.Top + [int](($area.Height - $targetHeight) / 2)

    # SWP_NOZORDER (0x0004). Size is preserved unless the window is larger
    # than the monitor's work area, in which case it is clamped to fit.
    $flags = [uint32]0x0004
    [OpenCodeWindow]::SetWindowPos($hwnd, [IntPtr]::Zero, $x, $y, $targetWidth, $targetHeight, $flags) | Out-Null
    [OpenCodeWindow]::SetForegroundWindow($hwnd) | Out-Null
}

function Wait-ForNewWindow([IntPtr[]]$before, [int]$timeoutMs = 8000) {
    $deadline = (Get-Date).AddMilliseconds($timeoutMs)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 150
        $now = Get-LauncherWindows
        foreach ($handle in $now) {
            if ($before -notcontains $handle) { return $handle }
        }
    }
    return [IntPtr]::Zero
}

$before = @(Get-LauncherWindows)
$wt = Get-Command wt.exe -ErrorAction SilentlyContinue

if ($wt) {
    Start-Process -FilePath "wt.exe" -ArgumentList @(
        "--size", "170,48",
        "-d", ('"' + $dir + '"'),
        "cmd", "/c", "opencode"
    )
    $hwnd = Wait-ForNewWindow $before
    if ($hwnd -ne [IntPtr]::Zero) {
        # Give Windows Terminal a moment to finish its first layout/resize.
        Start-Sleep -Milliseconds 300
        Move-ToCenter $hwnd
    }
    exit 0
}

# Fallback: classic console via cmd. Windows 11 may still host it in Windows
# Terminal if that is the system default terminal.
Start-Process -FilePath "cmd.exe" `
    -WorkingDirectory $dir `
    -ArgumentList @("/c", "mode con cols=170 lines=50 >nul & opencode")
$hwnd = Wait-ForNewWindow $before 5000
if ($hwnd -ne [IntPtr]::Zero) {
    Start-Sleep -Milliseconds 300
    Move-ToCenter $hwnd
}
exit 0
