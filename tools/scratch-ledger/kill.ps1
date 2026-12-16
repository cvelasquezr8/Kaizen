# Ends one process per entry, only when its creation time still matches the recorded one. One handle both checks
# the time and ends the process, so a PID reused after the check cannot be hit. Output: "<pid> <result>" per entry;
# result is killed, gone (no such process), "denied <code>", "start-mismatch <us>", unreadable or kill-failed.
# -list is "pid:startMicroseconds,pid:startMicroseconds" (start = CIM creation ticks / 10).
param([string]$list)
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class KzKill {
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint a, bool i, uint pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr h, out long c, out long e, out long k, out long u);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr h, uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  public static string Kill(uint pid, long startUs) {
    IntPtr h = OpenProcess(0x0001 | 0x1000, false, pid);
    if (h == IntPtr.Zero) { int err = Marshal.GetLastWin32Error(); return err == 87 ? "gone" : "denied " + err; }
    try { long c, e, k, u; if (!GetProcessTimes(h, out c, out e, out k, out u)) return "unreadable";
      long us = DateTime.FromFileTime(c).Ticks / 10; if (us != startUs) return "start-mismatch " + us;
      return TerminateProcess(h, 1) ? "killed" : "kill-failed"; } finally { CloseHandle(h); }
  }
}
'@
foreach ($pair in $list.Split(',')) { $p = $pair.Split(':'); "{0} {1}" -f $p[0], [KzKill]::Kill([uint32]$p[0], [long]$p[1]) }
