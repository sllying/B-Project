using System;
using System.IO;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

namespace BProject.Desktop
{
    // Compile this file with src/RecoveryStore*.cs and src/CapWire.cs only.
    // These are in-memory format/ACL boundaries. Never open a profile, invoke
    // DPAPI or CNG, create a file, or interpret a test token as an authorization.
    internal static partial class RecoveryStore
    {
        private static int cases;

        private static void Reject(Action operation)
        {
            try { operation(); }
            catch (InvalidDataException) { cases++; return; }
            catch (IOException) { cases++; return; }
            catch (DecoderFallbackException) { cases++; return; }
            throw new Exception("Invalid recovery input accepted");
        }

        private static void Check(bool success)
        {
            if (!success) throw new Exception("Recovery check failed");
            cases++;
        }

        private static RecoveryRecord FieldsOnly(long start, long end, string mode)
        {
            // Non-signatures and sentinel identifiers. Only the storage schema is exercised.
            var pair = new CapWire {
                { "kind", "pair" }, { "protocol", CapWire.Protocol }, { "capability", CapWire.Capability },
                { "companyId", "x" }, { "bindingId", "x" }, { "generation", 1 }, { "scope", "x" },
                { "deviceFingerprint", "x" }, { "registrationHash", "x" }, { "serverPublicKey", "x" },
                { "origin", "x" }, { "issuedAt", start }, { "expiresAt", end }, { "signature", "x" }
            };
            var lease = new CapWire {
                { "jobId", "x" }, { "issueId", "x" }, { "cardVersion", 1 }, { "fencingToken", 1 },
                { "nonce", "x" }, { "expiresAt", end }
            };
            var state = new CapWire {
                { "kind", "local-recovery-v1" }, { "registeredAt", start }, { "serverTime", start },
                { "pairing", pair }, { "mode", mode }, { "signature", "x" },
                { "lease", mode == "leased" || mode == "finishing" ? lease : null }
            };
            return new RecoveryRecord {
                DirectoryPath = @"Z:\界", WorkspaceIdentity = new string('A', 43),
                ExpiresAt = end, State = state.Json()
            };
        }

        private static void CheckFormat()
        {
            long now = CapWire.Now;
            long end = now + 60000;
            var prior = FieldsOnly(now, end, "ready");
            foreach (string mode in new[] { "ready", "polling", "leased", "finishing" })
            {
                var record = FieldsOnly(now, end, mode);
                byte[] raw = Encode(record);
                var decoded = Decode(raw);
                Check(record.DirectoryPath == decoded.DirectoryPath &&
                    record.WorkspaceIdentity == decoded.WorkspaceIdentity &&
                    record.State == decoded.State && decoded.ExpiresAt == end);
                Check(Array.TrueForAll(raw, b => b == 0));
                RequireSameGrant(prior, decoded);
            }
            byte[] valid = Encode(prior);
            string text = Utf8.GetString(valid);
            Reject(() => Decode(Utf8.GetBytes(text.Replace(Format, "other"))));
            Reject(() => Decode(Utf8.GetBytes(text + "\n")));
            Reject(() => Decode(Utf8.GetBytes(text.Substring(0, text.Length - 1))));
            Reject(() => Decode(Utf8.GetBytes(text.Replace("local-recovery-v1", "other"))));
            Reject(() => Decode(Utf8.GetBytes(text.Replace("inspect_csv@1", "other"))));
            Reject(() => Decode(Utf8.GetBytes(text.Replace("ready", "leased"))));
            Reject(() => Decode(Utf8.GetBytes(text.Replace("\"pairing\":", "\"pairing\":null,\"other\":"))));
            Reject(() => Decode(Utf8.GetBytes(text.Replace("\"registeredAt\":" + now, "\"registeredAt\":1"))));
            Reject(() => Decode(Utf8.GetBytes(text.Replace("{", "{\"extra\":1,"))));
            Reject(() => Decode(new byte[] { 0xff }));
            Reject(() => Decode(new byte[8193]));
            Reject(() => Encode(FieldsOnly(now, end, "other")));
            Reject(() => Encode(FieldsOnly(now, now + CapWire.BindingLifetime + 1, "ready")));
            Reject(() => Encode(FieldsOnly(now + 60000, now + 120000, "ready")));
            var old = FieldsOnly(1, 2, "ready");
            Validate(old, false); // Available only for authenticated offline cleanup.
            Reject(() => Encode(old));
            var changed = FieldsOnly(now, end, "ready");
            changed.ExpiresAt++;
            Reject(() => Encode(changed));
            changed.ExpiresAt--;
            changed.DirectoryPath = @"Z:\other";
            Reject(() => RequireSameGrant(prior, changed));
            changed.DirectoryPath = prior.DirectoryPath;
            changed.WorkspaceIdentity = new string('A', 42) + "B";
            Reject(() => Encode(changed));
            changed.WorkspaceIdentity = new string('A', 42) + "E";
            Reject(() => RequireSameGrant(prior, changed));
            changed.WorkspaceIdentity = prior.WorkspaceIdentity;
            changed.State = prior.State.Replace("\"generation\":1", "\"generation\":2");
            Reject(() => RequireSameGrant(prior, changed));
            var later = CapWire.Parse(prior.State);
            later["serverTime"] = now + 1;
            changed.State = later.Json();
            Reject(() => RequireSameGrant(changed, prior));
            changed.State = prior.State.Replace("\"lease\":", "\"result\":null,\"lease\":");
            Reject(() => Encode(changed));
            var leased = FieldsOnly(now, end, "leased");
            var linked = CapWire.Parse(leased.State);
            ((CapWire)linked["lease"])["expiresAt"] = end + 1;
            leased.State = linked.Json();
            Reject(() => Encode(leased));
            ((CapWire)linked["lease"])["expiresAt"] = end;
            linked["mode"] = "ready";
            leased.State = linked.Json();
            Reject(() => Encode(leased));

            Check(Unframe(Frame(new byte[] { 42 }))[0] == 42);
            Check(Unframe(Frame(new byte[MaxFile - 4])).Length == MaxFile - 4);
            Reject(() => Frame(new byte[MaxFile - 3]));
            Reject(() => Unframe(new byte[4]));
            Reject(() => Unframe(new byte[] { 2, 0, 0, 0, 1 }));
            Reject(() => Unframe(new byte[] { 1, 0, 0, 0, 1, 2 }));
        }

        private static void CheckBoundaries()
        {
            foreach (string path in new[] { null, "", @"Z:\", "relative", @"\\host\share", @"\\?\Z:\x",
                @"Z:\.", @"Z:\a\..\b", @"Z:\x:y", @"Z:\x\\y", @"Z:\x.", @"Z:\x ", "Z:\\a\nb" })
                Reject(() => ValidatePath(path));
            CheckObject(FileAttributes.Directory | FileAttributes.Hidden, 1, true);
            CheckObject(FileAttributes.Archive, 1, false);
            Reject(() => CheckObject(FileAttributes.Normal, 2, false));
            Reject(() => CheckObject(FileAttributes.Directory, 1, false));
            Reject(() => CheckObject(FileAttributes.ReparsePoint | FileAttributes.Directory, 1, true));
            Reject(() => CheckObject(FileAttributes.ReparsePoint, 1, false));
            Reject(() => CheckObject(FileAttributes.Offline, 1, false));
            Reject(() => CheckObject((FileAttributes)0x400000, 1, false));

            var owner = new SecurityIdentifier("S-1-5-21-1-2-3-1000");
            var other = new SecurityIdentifier("S-1-5-21-1-2-3-1001");
            var owned = new RawSecurityDescriptor(PrivateDescriptor(owner), 0);
            CheckPermissions(owned, owner, true);
            Reject(() => CheckPermissions(owned, other, true));
            string prefix = "O:" + owner.Value;
            string allow = "(A;;FA;;;" + owner.Value + ")";
            Reject(() => CheckPermissions(new RawSecurityDescriptor(prefix + "D:" + allow), owner, true));
            Reject(() => CheckPermissions(new RawSecurityDescriptor(prefix + "D:P" + allow + "(A;;FR;;;WD)"), owner, true));
            Reject(() => CheckPermissions(new RawSecurityDescriptor(prefix + "D:P(A;;FA;;;WD)"), owner, true));
            Reject(() => CheckPermissions(new RawSecurityDescriptor(prefix + "D:P(A;CI;FA;;;" + owner.Value + ")"), owner, true));
            Reject(() => CheckPermissions(new RawSecurityDescriptor(prefix + "D:P"), owner, true));
            Reject(() => CheckPermissions(new RawSecurityDescriptor(prefix + "D:P(A;;0x40;;;WD)"), owner, false));
            Reject(() => CheckPermissions(new RawSecurityDescriptor(prefix + "D:P(A;;WD;;;WD)"), owner, false));
            CheckPermissions(new RawSecurityDescriptor(prefix + "D:P(A;;FR;;;WD)"), owner, false);
        }

        private static int Main()
        {
            try
            {
                CheckFormat();
                CheckBoundaries();
                Console.WriteLine("RecoveryStore offline checks passed: " + cases);
                return 0;
            }
            catch (Exception error)
            {
                Console.Error.WriteLine("Stopped after {0} checks. {1}", cases, error.GetType().Name);
                return 1;
            }
        }
    }
}
