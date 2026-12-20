Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinApi {
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern IntPtr FindWindow(string c, string t);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L,T,R,B; }
}
"@

$outDir = "D:\workspaces\clio\docs"
if (-not (Test-Path $outDir)) { New-Item -ItemType Directory -Path $outDir | Out-Null }

# Find clio window
$proc = Get-Process -Name "clio" -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $proc) { Write-Host "clio not running"; exit 1 }

$hwnd = $proc.MainWindowHandle
[WinApi]::ShowWindow($hwnd, 9) | Out-Null   # SW_RESTORE
[WinApi]::SetForegroundWindow($hwnd) | Out-Null
Start-Sleep -Milliseconds 600

$r = New-Object WinApi+RECT
[WinApi]::GetWindowRect($hwnd, [ref]$r) | Out-Null
$w = $r.R - $r.L; $h = $r.B - $r.T
Write-Host "Window: ${w}x${h} at ($($r.L),$($r.T))"

$bmp = New-Object System.Drawing.Bitmap($w, $h)
$g   = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($r.L, $r.T, 0, 0, [System.Drawing.Size]::new($w,$h))
$bmp.Save("$outDir\screenshot-window.png")
$g.Dispose(); $bmp.Dispose()
Write-Host "Saved $outDir\screenshot-window.png"
