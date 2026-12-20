Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinApi2 {
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L,T,R,B; }
}
"@

$outDir = "D:\workspaces\clio\docs"

# Launch clio if not running
$proc = Get-Process -Name "clio" -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $proc) {
    Write-Host "Starting clio..."
    $proc = Start-Process "D:\workspaces\clio\src-tauri\target\release\clio.exe" -PassThru
    Start-Sleep -Seconds 5
}

$hwnd = $proc.MainWindowHandle
if ($hwnd -eq [IntPtr]::Zero) {
    # Try to find by window title
    Start-Sleep -Seconds 3
    $proc = Get-Process -Name "clio" -ErrorAction SilentlyContinue | Select-Object -First 1
    $hwnd = $proc.MainWindowHandle
}

[WinApi2]::ShowWindow($hwnd, 9) | Out-Null
[WinApi2]::SetForegroundWindow($hwnd) | Out-Null
Start-Sleep -Milliseconds 800

$r = New-Object WinApi2+RECT
[WinApi2]::GetWindowRect($hwnd, [ref]$r) | Out-Null
$w = $r.R - $r.L; $h = $r.B - $r.T
Write-Host "Window: ${w}x${h} at ($($r.L),$($r.T))"

if ($w -lt 100 -or $h -lt 100) { Write-Host "Invalid window size"; exit 1 }

$bmp = New-Object System.Drawing.Bitmap($w, $h)
$g   = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($r.L, $r.T, 0, 0, [System.Drawing.Size]::new($w,$h))
$bmp.Save("$outDir\screenshot-main.png")
$g.Dispose(); $bmp.Dispose()
Write-Host "Saved $outDir\screenshot-main.png (${w}x${h})"
