# Sizes and places the Meridian 24 app window after meridian24.pyw has
# opened it.
#
# Why this exists: Chrome ignores --start-maximized for app windows, and a window
# launched from a hidden process can come up minimised with an off-screen saved
# position. This finds the window by its title, restores it and puts it at 96%
# of the work area, centred, retrying for a few seconds in case the browser
# re-applies its own placement.
#
# Safe to run by hand while testing:
#   powershell -File engine	ools\place_window.ps1

param(
    [string]$TitlePrefix = "Meridian 24"
)

Add-Type -AssemblyName System.Windows.Forms

Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;

public class AppWindow
{
    public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
    [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);

    private static IntPtr found;
    private static string prefix;

    private static bool Visit(IntPtr hWnd, IntPtr lParam)
    {
        if (!IsWindowVisible(hWnd)) return true;
        var text = new StringBuilder(256);
        GetWindowText(hWnd, text, 256);
        if (text.ToString().StartsWith(prefix))
        {
            found = hWnd;
            return false;
        }
        return true;
    }

    public static IntPtr Find(string titlePrefix)
    {
        found = IntPtr.Zero;
        prefix = titlePrefix;
        EnumWindows(new EnumProc(Visit), IntPtr.Zero);
        return found;
    }
}
"@

$area = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$width = [int]($area.Width * 0.96)
$height = [int]($area.Height * 0.94)
$left = $area.X + [int](($area.Width - $width) / 2)
$top = $area.Y + [int](($area.Height - $height) / 2)

$handle = [IntPtr]::Zero
$deadline = (Get-Date).AddSeconds(15)
while ((Get-Date) -lt $deadline -and $handle -eq [IntPtr]::Zero) {
    Start-Sleep -Milliseconds 250
    $handle = [AppWindow]::Find($TitlePrefix)
}

if ($handle -eq [IntPtr]::Zero) { exit 1 }

# A window launched from a background process can come up minimised; restore it
# and place it. One retry covers the browser re-applying its own saved state as
# it finishes starting up - and stops short of fighting the user, who may
# minimise the window straight away.
for ($i = 0; $i -lt 2; $i++) {
    [void][AppWindow]::ShowWindow($handle, 9)                  # SW_RESTORE
    [void][AppWindow]::SetWindowPos($handle, [IntPtr]::Zero, $left, $top, $width, $height, 0x0040)  # SWP_SHOWWINDOW
    Start-Sleep -Milliseconds 1200
}

[void][AppWindow]::SetForegroundWindow($handle)
