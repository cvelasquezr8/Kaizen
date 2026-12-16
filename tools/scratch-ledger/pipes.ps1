# Lists the git fsmonitor daemon pipes with the pid serving each: "<server> <pipe name>". A busy pipe (error 231)
# gives no pid and prints the negative error code instead.
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class KzPipe {
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern IntPtr CreateFileW(string n, uint a, uint s, IntPtr sa, uint c, uint f, IntPtr t);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool GetNamedPipeServerProcessId(IntPtr h, out uint id);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  public static long Server(string n) { IntPtr h = CreateFileW(n, 0x80, 3, IntPtr.Zero, 3, 0, IntPtr.Zero); if (h == new IntPtr(-1)) return -Marshal.GetLastWin32Error(); uint id; bool ok = GetNamedPipeServerProcessId(h, out id); CloseHandle(h); return ok ? id : 0; }
}
'@
[System.IO.Directory]::GetFiles('\\.\pipe\') | ?{ $_ -like '*\fsmonitor--daemon.ipc' } | %{ "{0} {1}" -f [KzPipe]::Server($_), $_ }
