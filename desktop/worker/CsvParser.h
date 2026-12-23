#pragma once

#include <string_view>

namespace BProject::Desktop {

// One pass over the original bytes. Only the unfinished UTF-8 scalar and CSV
// grammar state survive a pipe read, even when a field spans the whole file.
class CsvParser final {
public:
    static constexpr unsigned maxBytes = 10 * 1024 * 1024;
    static constexpr unsigned maxRows = 100000;
    static constexpr unsigned maxColumns = 4096;

    bool append(std::string_view chunk) {
        if (chunk.size() > maxBytes - bytes_) return false;
        for (unsigned char byte : chunk) {
            ++bytes_;
            if (!decode(byte)) return false;
        }
        return true;
    }

    bool finish() {
        if (remaining_ || cr_ || field_ == Field::Quoted) return false;
        // A trailing record separator does not start another record.
        return atRowStart() ? rows_ != 0 : endRow();
    }

    unsigned bytes() const { return bytes_; }
    unsigned rows() const { return rows_; }
    unsigned columns() const { return columns_; }

private:
    enum class Field { Start, Bare, Quoted, AfterQuote };

    unsigned bytes_ = 0;
    unsigned rows_ = 0;
    unsigned columns_ = 0;
    unsigned column_ = 1;
    Field field_ = Field::Start;
    bool cr_ = false;

    unsigned remaining_ = 0;
    char32_t scalar_ = 0;
    char32_t minimum_ = 0;

    bool decode(unsigned char byte) {
        if (remaining_) {
            if ((byte & 0xc0) != 0x80) return false;
            scalar_ = (scalar_ << 6) | (byte & 0x3f);
            if (--remaining_) return true;
            // Exclude overlong sequences, UTF-16 surrogates and out-of-range values.
            if (scalar_ < minimum_ || (scalar_ >= 0xd800 && scalar_ <= 0xdfff)
                || scalar_ > 0x10ffff) return false;
            if (scalar_ == 0xfeff) return bytes_ == 3; // Initial UTF-8 BOM only.
            return consume(scalar_);
        }
        if (byte < 0x80) return consume(byte);
        if (byte < 0xc2 || byte > 0xf4) return false;
        if (byte < 0xe0) {
            remaining_ = 1;
            minimum_ = 0x80;
            scalar_ = byte & 0x1f;
        } else if (byte < 0xf0) {
            remaining_ = 2;
            minimum_ = 0x800;
            scalar_ = byte & 0x0f;
        } else {
            remaining_ = 3;
            minimum_ = 0x10000;
            scalar_ = byte & 0x07;
        }
        return true;
    }

    bool consume(char32_t c) {
        if (!c || (cr_ && c != '\n')) return false;
        cr_ = c == '\r';
        if (cr_) return true;

        if (field_ == Field::Quoted) {
            if (c == '"') field_ = Field::AfterQuote;
            return true;
        }
        if (c == '\n') return endRow();
        if (c == ',') {
            if (column_ == maxColumns) return false;
            ++column_;
            field_ = Field::Start;
            return true;
        }
        if (c == '"') {
            if (field_ == Field::Bare) return false;
            // A second quote after a closing quote escapes it.
            field_ = Field::Quoted;
            return true;
        }
        if (field_ == Field::AfterQuote) return false;
        field_ = Field::Bare;
        return true;
    }

    bool atRowStart() const {
        return column_ == 1 && field_ == Field::Start;
    }

    bool endRow() {
        if (atRowStart() || rows_ == maxRows) return false;
        if (rows_ == 0) columns_ = column_;
        if (column_ != columns_) return false;
        ++rows_;
        column_ = 1;
        field_ = Field::Start;
        return true;
    }
};

} // namespace BProject::Desktop
