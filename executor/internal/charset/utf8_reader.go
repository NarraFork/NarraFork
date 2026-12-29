package charset

import (
	"encoding/binary"
	"errors"
	"io"
	"unicode/utf16"
	"unicode/utf8"
)

// NewUTF8Reader converts r to UTF-8 without its byte order mark. It returns nil for every
// encoding but UTF-16 and UTF-32: in the others a newline is the byte '\n', so their lines
// can be found without converting them.
func NewUTF8Reader(r io.Reader, encoding string) io.Reader {
	out := &utf8Reader{src: r, start: true}
	switch encoding {
	case "utf-16le":
		out.unit, out.order = 2, binary.LittleEndian
	case "utf-16be":
		out.unit, out.order = 2, binary.BigEndian
	case "utf-32le":
		out.unit, out.order = 4, binary.LittleEndian
	case "utf-32be":
		out.unit, out.order = 4, binary.BigEndian
	default:
		return nil
	}
	return out
}

type utf8Reader struct {
	src   io.Reader
	unit  int
	order binary.ByteOrder
	in    [32 * 1024]byte
	kept  int // bytes at the front of in that wait for the rest of their character
	out   []byte
	buf   []byte
	start bool
	err   error
}

func (u *utf8Reader) Read(p []byte) (int, error) {
	for len(u.out) == 0 {
		if u.err != nil {
			return 0, u.err
		}
		n, err := u.src.Read(u.in[u.kept:])
		u.err = err
		u.convert(u.in[:u.kept+n], errors.Is(err, io.EOF))
	}
	n := copy(p, u.out)
	u.out = u.out[n:]
	return n, nil
}

func (u *utf8Reader) convert(in []byte, last bool) {
	u.buf = u.buf[:0]
	for len(in) >= u.unit {
		char, size := rune(0), u.unit
		if u.unit == 4 {
			// Values that are no character become U+FFFD in AppendRune.
			char = rune(min(u.order.Uint32(in), utf8.MaxRune+1))
		} else if char = rune(u.order.Uint16(in)); utf16.IsSurrogate(char) {
			if len(in) < 4 && !last {
				break
			}
			if len(in) >= 4 {
				if pair := utf16.DecodeRune(char, rune(u.order.Uint16(in[2:]))); pair != utf8.RuneError {
					char, size = pair, 4
				}
			}
		}
		if !u.start || char != 0xfeff {
			u.buf = utf8.AppendRune(u.buf, char)
		}
		u.start = false
		in = in[size:]
	}
	u.kept = copy(u.in[:], in)
	u.out = u.buf
}
