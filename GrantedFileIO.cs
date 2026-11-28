using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;

public static class GodpouriPathFiles {
    public sealed class Result {
        public string Revision;
        public long Size;
        public string Data;
        public long Matches;
    }

    private const int BufferSize = 65536;

    private static void CheckTime(long until) {
        if (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= until) throw new IOException("expired");
    }

    private static string Hex(byte[] bytes) { return BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant(); }

    private static string Revision(string identity, string hash) {
        using (var sha = SHA256.Create()) return Hex(sha.ComputeHash(Encoding.UTF8.GetBytes(identity + "\n" + hash)));
    }

    private static string Hash(Stream stream, long until) {
        stream.Position = 0;
        byte[] block = new byte[BufferSize];
        using (var sha = SHA256.Create()) {
            int used;
            while ((used = stream.Read(block, 0, block.Length)) > 0) {
                CheckTime(until);
                sha.TransformBlock(block, 0, used, block, 0);
            }
            sha.TransformFinalBlock(block, 0, 0);
            return Hex(sha.Hash);
        }
    }

    public static Result Read(FileStream stream, string identity, long offset, int length, string expected, long until) {
        if (offset < 0 || offset > stream.Length || length < 0 || length > BufferSize) throw new IOException("missing");
        string revision = Revision(identity, Hash(stream, until));
        if (!String.IsNullOrEmpty(expected) && expected != revision) throw new IOException("changed");
        stream.Position = offset;
        var bytes = new byte[(int)Math.Min((long)length, stream.Length - offset)];
        int used = 0;
        while (used < bytes.Length) {
            int read = stream.Read(bytes, used, bytes.Length - used);
            if (read == 0) throw new EndOfStreamException();
            used += read;
        }
        return new Result { Revision = revision, Size = stream.Length, Data = Convert.ToBase64String(bytes) };
    }

    private static void Copy(Stream input, Stream output, long count, long until, byte[] buffer) {
        while (count > 0) {
            CheckTime(until);
            int used = input.Read(buffer, 0, (int)Math.Min((long)buffer.Length, count));
            if (used == 0) throw new EndOfStreamException();
            output.Write(buffer, 0, used);
            count -= used;
        }
    }

    private static long ScanMatches(Stream file, byte[] pattern, bool overlapping, long until,
                                    Action<long> onMatch, HashAlgorithm hash) {
        if (pattern.Length == 0 || pattern.Length > BufferSize) throw new IOException("match");
        var prefix = new int[pattern.Length];
        for (int i = 1, j = 0; i < pattern.Length; i++) {
            while (j > 0 && pattern[i] != pattern[j]) j = prefix[j - 1];
            if (pattern[i] == pattern[j]) j++;
            prefix[i] = j;
        }
        // یک عبارت ممکنه از آخر یک بلوک شروع بشه. وضعیت تطابق رو تا بلوک بعدی نگه دار.
        file.Position = 0;
        byte[] block = new byte[BufferSize];
        int used, matched = 0;
        long visited = 0, matches = 0;
        while ((used = file.Read(block, 0, block.Length)) > 0) {
            CheckTime(until);
            if (hash != null) hash.TransformBlock(block, 0, used, block, 0);
            for (int i = 0; i < used; i++) {
                while (matched > 0 && block[i] != pattern[matched]) matched = prefix[matched - 1];
                if (block[i] == pattern[matched]) matched++;
                if (matched == pattern.Length) {
                    matches++;
                    if (onMatch != null) onMatch(visited + i + 1 - matched);
                    // توی «همه رو عوض کن» هر بایت فقط یک بار مصرف می‌شه. ویرایش تکی باید ابهام رو هم ببینه.
                    matched = overlapping ? prefix[matched - 1] : 0;
                }
            }
            visited += used;
        }
        if (hash != null) hash.TransformFinalBlock(block, 0, 0);
        return matches;
    }

    public static Result Count(FileStream file, string identity, byte[] pattern, string expected, long until) {
        using (var sha = SHA256.Create()) {
            long matches = ScanMatches(file, pattern, false, until, null, sha);
            string revision = Revision(identity, Hex(sha.Hash));
            if (!String.IsNullOrEmpty(expected) && revision != expected) throw new IOException("changed");
            return new Result { Size = file.Length, Matches = matches, Revision = revision };
        }
    }

    private static FileStream Scratch(string privateDirectory) {
        string name = Path.Combine(privateDirectory, Guid.NewGuid().ToString("N") + ".part");
        return new FileStream(name, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None,
                              BufferSize, FileOptions.DeleteOnClose);
    }

    public static Result Write(FileStream target, string identity, string staged, string expected,
                               byte[] before, byte[] after, bool creating, bool bulk, long expectedMatches,
                               string cache, long until) {
        byte[] buffer = new byte[BufferSize];
        long matches = 0;
        using (var old = Scratch(cache))
        using (var modified = Scratch(cache)) {
            if (!creating) {
                target.Position = 0;
                Copy(target, old, target.Length, until, buffer);
                if (!String.IsNullOrEmpty(expected) && Revision(identity, Hash(old, until)) != expected)
                    throw new IOException("changed");
            }
            if (before != null && before.Length != 0) {
                if (bulk && (String.IsNullOrEmpty(expected) || expectedMatches < 1)) throw new IOException("count");
                long required = bulk ? expectedMatches : 1;
                string mismatch = bulk ? "count" : "match";
                target.Position = 0;
                // از نسخهٔ پشتیبان می‌شمریم و از فایل قفل‌شده می‌خونیم. تا آخر شمارش به مقصد دست نمی‌زنیم.
                ScanMatches(old, before, !bulk, until, delegate(long offset) {
                    if (++matches > required) throw new IOException(mismatch);
                    Copy(target, modified, offset - target.Position, until, buffer);
                    modified.Write(after, 0, after.Length);
                    target.Position = offset + before.Length;
                }, null);
                if (matches != required) throw new IOException(mismatch);
                Copy(target, modified, old.Length - target.Position, until, buffer);
            }
            using (var source = String.IsNullOrEmpty(staged) ? null : File.OpenRead(staged)) {
                Stream next = source == null ? (Stream)modified : source;
                string intended = Hash(next, until);
                CheckTime(until);
                try {
                    next.Position = 0;
                    target.Position = 0;
                    Copy(next, target, next.Length, until, buffer);
                    target.SetLength(next.Length);
                    target.Flush(true);
                    if (Hash(target, until) != intended) throw new IOException("io");
                } catch {
                    if (!creating) {
                        try {
                            old.Position = 0;
                            target.Position = 0;
                            Copy(old, target, old.Length, Int64.MaxValue, buffer);
                            target.SetLength(old.Length);
                            target.Flush(true);
                            if (Hash(target, Int64.MaxValue) != Hash(old, Int64.MaxValue)) throw new IOException("unknown");
                        } catch { throw new IOException("unknown"); }
                    }
                    throw;
                }
                return new Result { Revision = Revision(identity, intended), Size = target.Length, Matches = matches };
            }
        }
    }
}
