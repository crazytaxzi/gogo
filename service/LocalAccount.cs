using Microsoft.Win32.SafeHandles;
using System.ComponentModel;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security;
using System.Security.AccessControl;
using System.Security.Principal;

namespace Sentionce.Service;

// Normal MCP connections must match the server's unelevated identity,
// integrity level and OS-assigned logon session. Desktop presence is separate.
sealed record LocalAccount(SecurityIdentifier Sid, SecurityIdentifier Integrity, uint Session)
{
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool GetTokenInformation(SafeAccessTokenHandle token, int infoClass,
        IntPtr buffer, int size, out int required);

    public static LocalAccount Current(bool client = false)
    {
        using var user = WindowsIdentity.GetCurrent(ifImpersonating: client);
        if (user?.User is not { } sid || user.IsAnonymous || user.IsSystem ||
            sid.IsWellKnown(WellKnownSidType.LocalServiceSid) ||
            sid.IsWellKnown(WellKnownSidType.NetworkServiceSid))
            throw new HostFailure("UNSAFE_IDENTITY");

        const int tokenSessionId = 12, tokenElevation = 20, tokenIntegrityLevel = 25;
        const int size = 256; // TOKEN_MANDATORY_LABEL including its inline SID
        var buffer = Marshal.AllocHGlobal(size);
        try
        {
            // TOKEN_ELEVATION is a single DWORD. Windows rejects a larger length
            // with ERROR_BAD_LENGTH even when the allocation is large enough.
            if (!GetTokenInformation(user.AccessToken, tokenElevation, buffer, sizeof(uint), out int length) ||
                length != sizeof(uint) ||
                Marshal.ReadInt32(buffer) != 0 ||
                !GetTokenInformation(user.AccessToken, tokenSessionId, buffer, sizeof(uint), out length) ||
                length != sizeof(uint))
                throw new HostFailure("UNSAFE_IDENTITY");
            uint session = unchecked((uint)Marshal.ReadInt32(buffer));
            if (session == uint.MaxValue ||
                !GetTokenInformation(user.AccessToken, tokenIntegrityLevel, buffer, size, out _))
                throw new HostFailure("UNSAFE_IDENTITY");

            return new(sid, new SecurityIdentifier(Marshal.ReadIntPtr(buffer)), session);
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    public NamedPipeServerStream Listen(string name) => ListenAs(name, Sid);

    internal static NamedPipeServerStream ListenAs(string name, SecurityIdentifier account)
    {
        var acl = new PipeSecurity();
        acl.SetAccessRuleProtection(true, false);
        acl.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null),
            PipeAccessRights.FullControl, AccessControlType.Deny));
        acl.AddAccessRule(new PipeAccessRule(account, PipeAccessRights.FullControl, AccessControlType.Allow));
        try
        {
            // A single server instance reserves the name across Disconnect and reconnect.
            return NamedPipeServerStreamAcl.Create(name, PipeDirection.InOut, 1,
                PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.FirstPipeInstance,
                16384, 16384, acl);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            throw new HostFailure("PIPE_UNAVAILABLE");
        }
    }

    public bool Accepts(NamedPipeServerStream pipe)
    {
        bool trusted = false;
        try
        {
            // Inspect the OS token for the first byte. The callback is synchronous
            // and ends before any actual request processing or process creation.
            pipe.RunAsClient(() =>
            {
                try { trusted = Current(client: true) == this; }
                catch (Exception ex) when (ex is HostFailure or SecurityException or
                    UnauthorizedAccessException or Win32Exception) { trusted = false; }
            });
            return trusted;
        }
        catch (UnauthorizedAccessException) { return false; }
    }
}
