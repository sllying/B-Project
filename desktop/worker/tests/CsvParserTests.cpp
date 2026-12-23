// Standalone in-memory test. desktop/build.ps1 only builds top-level worker
// sources. This executable has no pipe reader, command switches or file I/O.
#include "../CsvParser.h"

#include <string>

namespace {

using BProject::Desktop::CsvParser;
using namespace std::string_view_literals;

// Try every possible read boundary in each short input, including within a
// multibyte scalar, between CR and LF and between two escaped quotes.
bool check(std::string_view text, unsigned rows = 0, unsigned columns = 0) {
    for (size_t split = 0; split <= text.size(); ++split) {
        CsvParser parser;
        const bool ok = parser.append(text.substr(0, split))
            && parser.append(text.substr(split)) && parser.finish();
        if (ok != (rows != 0)) return false;
        if (ok && (parser.bytes() != text.size() || parser.rows() != rows
                   || parser.columns() != columns)) return false;
    }
    return true;
}

} // namespace

int main() {
    if (!check("x", 1, 1) || !check("x\n", 1, 1) || !check("\"\"", 1, 1)) return __LINE__;
    if (!check(",,\r\n,x,\n\"\",,", 3, 3)) return __LINE__;
    if (!check("\xef\xbb\xbf\"a,b\",c\r\n\"x\r\ny\nz\",\"a\"\"b\"\n", 2, 2)) return __LINE__;
    if (!check("\"\"\"\",=1+1\n+2,-3", 2, 2)) return __LINE__;
    if (!check(u8"\u00e9,\u4e00\n\U0001f600,\u20ac", 2, 2)) return __LINE__;
    if (!check("\xc2\x80\xe0\xa0\x80\xed\x9f\xbf\xf0\x90\x80\x80\xf4\x8f\xbf\xbf", 1, 1)) return __LINE__;

    for (auto invalid : {
        ""sv, "\xef\xbb\xbf"sv, "\n"sv, "\r\n"sv, "x\n\n"sv, "\xef\xbb\xbf\xef\xbb\xbfx"sv,
        "x\r"sv, "x\ry"sv, "x\r\r\n"sv, "\"x\ry\""sv, "x,\ny"sv, "x\ny,\n"sv,
        "\""sv, "\"x"sv, "x\""sv, "\"x\"y"sv, "\"x\" \""sv, "\"\"\""sv, "\"x\"\"y"sv,
        "x\0y"sv, "\"\0\""sv, "\x80"sv, "x\xc0\x80"sv, "\xc2"sv, "\xc2,"sv,
        "\xe0\x9f\xbf"sv, "\xed\xa0\x80"sv, "\xef\xbb"sv, "\xf0\x8f\xbf\xbf"sv,
        "\xf0\x90\x80"sv, "\xf4\x90\x80\x80"sv, "\xf5\x80\x80\x80"sv, "\xff"sv
    }) {
        if (!check(invalid)) return __LINE__;
    }

    CsvParser wide;
    if (!wide.append(std::string(4095, ','))) return __LINE__;
    auto tooWide = wide;
    if (!wide.finish() || wide.columns() != 4096 || tooWide.append(",")) return __LINE__;

    CsvParser tall;
    for (unsigned i = 0; i < 100000; ++i) {
        if (!tall.append("x\n")) return __LINE__;
    }
    auto tooTall = tall;
    if (!tall.finish() || tall.rows() != 100000) return __LINE__;
    if (tooTall.append("x") && tooTall.finish()) return __LINE__;

    CsvParser full;
    const std::string block(4096, 'x');
    for (unsigned i = 0; i < 2560; ++i) {
        if (!full.append(block)) return __LINE__;
    }
    auto tooLarge = full;
    if (full.bytes() != 10485760 || !full.finish() || tooLarge.append("x")) return __LINE__;
    return 0;
}
