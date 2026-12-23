using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;

namespace BProject.Desktop
{
    // cap/1 has only two object levels, ASCII tokens, positive integers and null.
    // General Framework deserializers discard duplicate keys before validation.
    internal sealed class CapWire : SortedDictionary<string, object>
    {
        internal const int Limit = 4096;
        internal const int Skew = 30000;
        internal const int RegistrationLifetime = 600000;
        internal const int BindingLifetime = 86400000;
        internal const int LeaseLifetime = 300000;
        internal const string Protocol = "cap/1";
        internal const string Capability = "inspect_csv@1";
        private const long LastInstant = 253402300799999;
        private static readonly Regex Token = new Regex(@"\A[A-Za-z0-9_:@./\[\]-]{1,300}\z");
        private static readonly Regex Uuid = new Regex(
            @"\A[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z");

        internal CapWire() : base(StringComparer.Ordinal) { }

        internal static long Now { get { return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); } }

        internal static void Require(bool valid)
        {
            if (!valid) throw new InvalidDataException("设备授权或回执无效，已停止。请在协作工作台核对。");
        }

        internal static bool IsDigest(string value)
        {
            return value != null && value.Length == 64 && Regex.IsMatch(value, @"\A[a-f0-9]{64}\z");
        }

        internal void Fields(params string[] fields)
        {
            Require(Count == fields.Length);
            foreach (string field in fields) Require(ContainsKey(field));
        }

        internal string Text(string field)
        {
            string s = this[field] as string;
            Require(s != null);
            return s;
        }

        internal string Id(string field)
        {
            string id = Text(field);
            Require(Uuid.IsMatch(id));
            return id;
        }

        internal long Instant(string field)
        {
            Require(this[field] is long);
            return (long)this[field];
        }

        internal int Version(string field)
        {
            long value = Instant(field);
            Require(value <= Int32.MaxValue);
            return (int)value;
        }

        internal byte[] SigningBytes()
        {
            return Encoding.UTF8.GetBytes(Json(true));
        }

        internal string Json(bool omitSignature = false)
        {
            var json = new StringBuilder("{");
            foreach (var item in this)
            {
                if (omitSignature && item.Key == "signature") continue;
                if (json.Length != 1) json.Append(',');
                Require(Token.IsMatch(item.Key));
                json.Append('"').Append(item.Key).Append("\":");
                object v = item.Value;
                if (v == null) json.Append("null");
                else if (v is CapWire) json.Append(((CapWire)v).Json());
                else if (v is string)
                {
                    Require(Token.IsMatch((string)v));
                    json.Append('"').Append((string)v).Append('"');
                }
                else
                {
                    Require(v is int || v is long);
                    long number = Convert.ToInt64(v, CultureInfo.InvariantCulture);
                    Require(number > 0 && number <= LastInstant);
                    json.Append(number.ToString(CultureInfo.InvariantCulture));
                }
            }
            Require(json.Length < Limit);
            return json.Append('}').ToString();
        }

        internal static CapWire Parse(string input)
        {
            Require(input != null && input.Length <= Limit);
            return new Reader(input).Read();
        }

        private sealed class Reader
        {
            private readonly string source;
            private int index;

            internal Reader(string input) { source = input; }

            internal CapWire Read()
            {
                CapWire value = Object(false);
                SkipSpace();
                Require(index == source.Length);
                return value;
            }

            private void SkipSpace()
            {
                while (index < source.Length && " \t\r\n".IndexOf(source[index]) >= 0) index++;
            }

            private bool Take(char c)
            {
                SkipSpace();
                if (index >= source.Length || source[index] != c) return false;
                index++;
                return true;
            }

            private string Quoted()
            {
                Require(Take('"'));
                int end = source.IndexOf('"', index);
                Require(end > index && end - index <= 300);
                string value = source.Substring(index, end - index);
                Require(Token.IsMatch(value)); // No escapes or Unicode aliases.
                index = end + 1;
                return value;
            }

            private CapWire Object(bool nested)
            {
                Require(Take('{'));
                var result = new CapWire();
                do
                {
                    string key = Quoted();
                    Require(result.Count < 16 && !result.ContainsKey(key) && Take(':'));
                    SkipSpace();
                    Require(index < source.Length);
                    char c = source[index];
                    if (c == '"') result.Add(key, Quoted());
                    else if (c == '{' && !nested) result.Add(key, Object(true));
                    else if (c == 'n' && String.CompareOrdinal(source, index, "null", 0, 4) == 0)
                    {
                        index += 4;
                        result.Add(key, null);
                    }
                    else
                    {
                        Require(c >= '1' && c <= '9');
                        long n = 0;
                        while (index < source.Length && source[index] >= '0' && source[index] <= '9')
                        {
                            n = n * 10 + (source[index++] - '0');
                            Require(n <= LastInstant);
                        }
                        result.Add(key, n);
                    }
                } while (Take(','));
                Require(Take('}'));
                return result;
            }
        }
    }
}
