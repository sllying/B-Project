#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <bcrypt.h>
#include <cstdio>

#include "CsvParser.h"

namespace {

using BProject::Desktop::CsvParser;
static_assert(sizeof(void*) == 8, "CSV worker requires a 64-bit build");

bool tokenFlag(TOKEN_INFORMATION_CLASS kind, DWORD expected) {
    DWORD value = 0, size = 0;
    return GetTokenInformation(GetCurrentProcessToken(), kind, &value, sizeof(value), &size)
        && size == sizeof(value) && value == expected;
}

bool restrictedUser() {
    const HANDLE token = GetCurrentProcessToken();
    DWORD size = 0, session = 0;
    TOKEN_ELEVATION elevation{};
    TOKEN_GROUPS capabilities{};
    if (!tokenFlag(TokenIsAppContainer, 1)
        || !tokenFlag(TokenIsLessPrivilegedAppContainer, 1)
        || !tokenFlag(TokenUIAccess, 0)
        || !GetTokenInformation(token, TokenCapabilities, &capabilities, sizeof(capabilities), &size)
        || size < sizeof(DWORD) || capabilities.GroupCount != 0
        || !GetTokenInformation(token, TokenElevation, &elevation, sizeof(elevation), &size)
        || size != sizeof(elevation) || elevation.TokenIsElevated
        || !GetTokenInformation(token, TokenSessionId, &session, sizeof(session), &size)
        || size != sizeof(session) || session == 0) return false;

    // Fail closed on oversized tokens. All returned SID pointers refer to this
    // buffer and are consumed before the next query overwrites it.
    alignas(TOKEN_GROUPS) BYTE buffer[64 * 1024];
    if (!GetTokenInformation(token, TokenIntegrityLevel, buffer, sizeof(buffer), &size)) return false;
    const auto integrity = reinterpret_cast<const TOKEN_MANDATORY_LABEL*>(buffer)->Label.Sid;
    if (!IsWellKnownSid(integrity, WinLowLabelSid)
        && !IsWellKnownSid(integrity, WinUntrustedLabelSid)) return false;

    if (!GetTokenInformation(token, TokenUser, buffer, sizeof(buffer), &size)) return false;
    const auto user = reinterpret_cast<const TOKEN_USER*>(buffer)->User.Sid;
    if (IsWellKnownSid(user, WinAnonymousSid) || IsWellKnownSid(user, WinLocalSystemSid)
        || IsWellKnownSid(user, WinLocalServiceSid)
        || IsWellKnownSid(user, WinNetworkServiceSid)) return false;

    if (!GetTokenInformation(token, TokenGroups, buffer, sizeof(buffer), &size)) return false;
    const auto groups = reinterpret_cast<const TOKEN_GROUPS*>(buffer);
    bool interactive = false;
    for (DWORD i = 0; i < groups->GroupCount; ++i) {
        const auto& group = groups->Groups[i];
        if (IsWellKnownSid(group.Sid, WinServiceSid) || IsWellKnownSid(group.Sid, WinBatchSid)) return false;
        if (!(group.Attributes & SE_GROUP_ENABLED)) continue;
        if (IsWellKnownSid(group.Sid, WinBuiltinAdministratorsSid)) return false;
        if (IsWellKnownSid(group.Sid, WinInteractiveSid)) interactive = true;
    }
    return interactive;
}

bool restrictedJob() {
    BOOL assigned = FALSE;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION job{};
    if (!IsProcessInJob(GetCurrentProcess(), nullptr, &assigned) || !assigned
        || !QueryInformationJobObject(nullptr, JobObjectExtendedLimitInformation,
                                      &job, sizeof(job), nullptr)) return false;

    constexpr DWORD required = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS
        | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION
        | JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_JOB_MEMORY
        | JOB_OBJECT_LIMIT_PROCESS_TIME | JOB_OBJECT_LIMIT_JOB_TIME;
    constexpr DWORD breakaway = JOB_OBJECT_LIMIT_BREAKAWAY_OK | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
    constexpr SIZE_T memory = 128 * 1024 * 1024;
    constexpr LONGLONG second = 10000000; // Job time is measured in 100 ns units.
    const auto& limits = job.BasicLimitInformation;
    return (limits.LimitFlags & required) == required && !(limits.LimitFlags & breakaway)
        && limits.ActiveProcessLimit == 1
        && job.ProcessMemoryLimit > 0 && job.ProcessMemoryLimit <= memory
        && job.JobMemoryLimit > 0 && job.JobMemoryLimit <= memory
        && limits.PerProcessUserTimeLimit.QuadPart > 0 && limits.PerProcessUserTimeLimit.QuadPart <= 5 * second
        && limits.PerJobUserTimeLimit.QuadPart > 0 && limits.PerJobUserTimeLimit.QuadPart <= 7 * second;
}

bool bytePipe(HANDLE handle, DWORD end) {
    DWORD flags = 0;
    return handle && handle != INVALID_HANDLE_VALUE && GetFileType(handle) == FILE_TYPE_PIPE
        && GetNamedPipeInfo(handle, &flags, nullptr, nullptr, nullptr)
        && flags == (PIPE_TYPE_BYTE | end);
}

bool readCsv(HANDLE input, CsvParser& parser, BCRYPT_HASH_HANDLE hash) {
    BYTE buffer[16 * 1024];
    for (;;) {
        // Even at exactly 10 MiB we need EOF, not a digest of a valid prefix.
        const DWORD remaining = CsvParser::maxBytes - parser.bytes();
        const DWORD requested = remaining < sizeof(buffer) ? remaining + 1 : sizeof(buffer);
        DWORD count = 0;
        if (!ReadFile(input, buffer, requested, &count, nullptr)) {
            return GetLastError() == ERROR_BROKEN_PIPE && parser.finish();
        }
        if (!count || !parser.append({reinterpret_cast<const char*>(buffer), count})
            || !BCRYPT_SUCCESS(BCryptHashData(hash, buffer, count, 0))) return false;
    }
}

bool inspect(HANDLE input, HANDLE output) {
    CsvParser parser;
    BYTE digest[32];
    BCRYPT_HASH_HANDLE hash = nullptr;
    if (!BCRYPT_SUCCESS(BCryptCreateHash(BCRYPT_SHA256_ALG_HANDLE, &hash, nullptr, 0,
                                         nullptr, 0, 0))) return false;
    const bool success = readCsv(input, parser, hash)
        && BCRYPT_SUCCESS(BCryptFinishHash(hash, digest, sizeof(digest), 0));
    if (!BCRYPT_SUCCESS(BCryptDestroyHash(hash)) || !success) return false;

    constexpr char hex[] = "0123456789abcdef";
    char sha256[65]{};
    for (unsigned i = 0; i < sizeof(digest); ++i) {
        sha256[2 * i] = hex[digest[i] >> 4];
        sha256[2 * i + 1] = hex[digest[i] & 15];
    }
    char line[96];
    const int size = std::snprintf(line, sizeof(line), "BP1 %u %s %u %u\n",
                                   parser.bytes(), sha256, parser.rows(), parser.columns());
    if (size <= 0 || size >= static_cast<int>(sizeof(line))) return false;
    DWORD written = 0;
    const DWORD length = static_cast<DWORD>(size);
    return WriteFile(output, line, length, &written, nullptr) && written == length;
}

} // namespace

int wmain(int argc, wchar_t**) {
    if (argc != 1 || !restrictedUser() || !restrictedJob()) return 1;
    const HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    const HANDLE output = GetStdHandle(STD_OUTPUT_HANDLE);
    // CreatePipe gives the server read end to stdin and the client write end
    // of a separate pipe to stdout. Never accept a console, file or socket.
    if (!bytePipe(input, PIPE_SERVER_END) || !bytePipe(output, PIPE_CLIENT_END)) return 1;
    return inspect(input, output) ? 0 : 1;
}
