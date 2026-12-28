package charset

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"os"
	"strings"
	"testing"
	"testing/iotest"
	"unicode/utf16"
	"unicode/utf8"
)

// The answers in testdata/detect.json are detectEncoding's, which encoding-detection.test.ts
// checks against the same file.
func TestDetectAgreesWithTheServer(t *testing.T) {
	raw, err := os.ReadFile("testdata/detect.json")
	if err != nil {
		t.Fatal(err)
	}
	var samples []struct {
		Sample  string
		DataB64 string
		Cut     bool
		Want    string
	}
	if err := json.Unmarshal(raw, &samples); err != nil {
		t.Fatal(err)
	}
	for _, s := range samples {
		text, err := base64.StdEncoding.DecodeString(s.DataB64)
		if err != nil {
			t.Fatal(err)
		}
		if got := Detect(text, s.Cut); got != s.Want {
			t.Errorf("%s: got %s, want %s", s.Sample, got, s.Want)
		}
	}
}

func TestUTF8Reader(t *testing.T) {
	const text = "a\n中文😀\n\uFEFFb"
	for encoding, encode := range map[string]func(string) []byte{
		"utf-16le": func(s string) []byte { return units(utf16.Encode([]rune(s)), 2, false) },
		"utf-16be": func(s string) []byte { return units(utf16.Encode([]rune(s)), 2, true) },
		"utf-32le": func(s string) []byte { return units([]rune(s), 4, false) },
		"utf-32be": func(s string) []byte { return units([]rune(s), 4, true) },
	} {
		for name, input := range map[string]string{"": text, " with a byte order mark": "\uFEFF" + text} {
			data := string(encode(input))
			for _, r := range []io.Reader{strings.NewReader(data), iotest.OneByteReader(strings.NewReader(data))} {
				got, err := io.ReadAll(NewUTF8Reader(r, encoding))
				if err != nil || string(got) != text {
					t.Errorf("%s%s: got %q, %v", encoding, name, got, err)
				}
			}
		}
	}
	// A lone surrogate, then a cut unit.
	got, err := io.ReadAll(NewUTF8Reader(strings.NewReader("\x00\xd8a\x00\x01\xd8b"), "utf-16le"))
	if err != nil || string(got) != string(utf8.RuneError)+"a"+string(utf8.RuneError) {
		t.Errorf("damaged UTF-16: got %q, %v", got, err)
	}
	if NewUTF8Reader(strings.NewReader(""), "gb18030") != nil {
		t.Error("gb18030 lines need no conversion")
	}
}

func units[T uint16 | rune](values []T, size int, bigEndian bool) []byte {
	var out []byte
	for _, v := range values {
		for i := range size {
			shift := 8 * i
			if bigEndian {
				shift = 8 * (size - 1 - i)
			}
			out = append(out, byte(uint32(v)>>shift))
		}
	}
	return out
}
