// Package charset judges the encoding of a text file the way NarraFork's server does.
//
// The server judges local files with the npm package chardet (MIT, Dmitry Shirokov; the
// algorithm is ICU's). This is a port of it, quirks included: the two must agree, or a file
// read as one encoding could be written back as another. testdata/detect.json holds both
// to the same answers, and scripts/generate-charset-tables.ts copies the tables.
package charset

import (
	"bytes"
	"math"
	"slices"
	"strings"
	"unicode/utf8"
)

// UTF8 is also the answer when no encoding is likely enough.
const UTF8 = "utf-8"

// confidenceThreshold is CONFIDENCE_THRESHOLD in server/lib/agent/tools/encoding-core.ts.
const confidenceThreshold = 70

// Match encoding-core.ts:analysisSample. Skip plain-ASCII headers in half-window
// steps so there is room for text after the first non-ASCII byte or NUL.
func analysisSample(text []byte) []byte {
	const limit = 16 * 1024
	for len(text) > limit {
		if bytes.IndexFunc(text[:limit/2], func(r rune) bool { return r == 0 || r >= utf8.RuneSelf }) >= 0 {
			break
		}
		text = text[limit/2:]
	}
	return text[:min(len(text), limit)]
}

// Detect returns the encoding of text as a lower-case name. cut says that more of the file
// follows, so the last character may be incomplete.
func Detect(text []byte, cut bool) string {
	best, confidence := UTF8, confidenceThreshold-1
	// The first of equally confident answers wins.
	consider := func(name string, c int) {
		if c > confidence {
			best, confidence = name, c
		}
	}
	valid := text
	if cut {
		valid = trimIncomplete(text)
	}
	// Validate before sampling. JIS X 0208 designations are themselves ASCII;
	// treating them as UTF-8 could introduce mixed encodings on edit.
	isUTF8 := utf8.Valid(valid)
	if isUTF8 && bytes.IndexByte(text, 0) < 0 {
		if bytes.IndexByte(text, 0x1b) >= 0 &&
			(bytes.Contains(text, []byte("\x1b$B")) || bytes.Contains(text, []byte("\x1b$@"))) &&
			bytes.IndexFunc(text, func(r rune) bool { return r >= utf8.RuneSelf }) < 0 {
			return "iso-2022-jp"
		}
		return UTF8
	}
	text = analysisSample(text)
	if !isUTF8 {
		consider(UTF8, utf8Confidence(text))
	}
	consider("utf-16be", utf16Confidence(text, true))
	consider("utf-16le", utf16Confidence(text, false))
	consider("utf-32be", utf32Confidence(text, true))
	consider("utf-32le", utf32Confidence(text, false))
	if isUTF8 {
		return best
	}
	for i := 0; i < len(multiByteCharsets) && confidence < 100; i++ {
		consider(multiByteCharsets[i].name, multiByteCharsets[i].confidence(text))
	}
	if confidence == 100 {
		return best
	}
	// iconv-lite cannot decode chardet's other ISO-2022 guesses.
	c1 := hasC1(text)
	for i := range singleByteCharsets {
		s := &singleByteCharsets[i]
		name := s.name
		if c1 {
			name = s.nameWithC1
		}
		consider(strings.ToLower(name), s.confidence(text))
	}
	return best
}

// trimIncomplete drops a UTF-8 character that the end of text cuts off.
func trimIncomplete(text []byte) []byte {
	for back := 1; back <= min(3, len(text)); back++ {
		lead := text[len(text)-back]
		size := 1
		switch {
		case lead&0xc0 == 0x80:
			continue
		case lead >= 0xf0:
			size = 4
		case lead >= 0xe0:
			size = 3
		case lead >= 0xc0:
			size = 2
		}
		if size > back {
			return text[:len(text)-back]
		}
		break
	}
	return text
}

func hasC1(text []byte) bool {
	return slices.ContainsFunc(text, func(b byte) bool { return b >= 0x80 && b <= 0x9f })
}

func utf8Confidence(text []byte) int {
	valid, invalid := 0, 0
	for i := 0; i < len(text); i++ {
		b := text[i]
		trail := 0
		switch {
		case b < 0x80:
			continue
		case b&0xe0 == 0xc0:
			trail = 1
		case b&0xf0 == 0xe0:
			trail = 2
		case b&0xf8 == 0xf0:
			trail = 3
		default:
			invalid++
		}
		if invalid > 5 && trail == 0 {
			break
		}
		// After a stray byte trail never reaches 0 below: every trail byte that follows
		// belongs to it.
		for {
			i++
			if i >= len(text) {
				break
			}
			if text[i]&0xc0 != 0x80 {
				invalid++
				break
			}
			trail--
			if trail == 0 {
				valid++
				break
			}
		}
	}
	return unicodeConfidence(bytes.HasPrefix(text, []byte{0xef, 0xbb, 0xbf}), valid, invalid)
}

// utf16Confidence is 100 for a byte order mark. Without one it looks for Latin text at the start.
func utf16Confidence(text []byte, bigEndian bool) int {
	mark, high := []byte{0xff, 0xfe}, 1
	if bigEndian {
		mark, high = []byte{0xfe, 0xff}, 0
	}
	if bytes.HasPrefix(text, mark) {
		if !bigEndian && bytes.HasPrefix(text, []byte{0xff, 0xfe, 0, 0}) {
			return 0 // UTF-32
		}
		return 100
	}
	start := text[:min(30, len(text))]
	if len(start) < 4 {
		return 0
	}
	confidence := 10
	for i := 0; i < len(start)-1; i += 2 {
		unit := int(start[i+high])<<8 | int(start[i+1-high])
		if unit == 0 {
			confidence -= 10
		} else if (unit >= 0x20 && unit <= 0xff) || unit == '\n' {
			confidence += 10
		}
		if confidence == 0 || confidence == 100 {
			break
		}
	}
	if confidence <= 10 {
		return 0
	}
	return confidence
}

func utf32Confidence(text []byte, bigEndian bool) int {
	at := func(i int) uint32 {
		if i < len(text) {
			return uint32(text[i])
		}
		return 0
	}
	char := func(i int) uint32 {
		if bigEndian {
			return at(i)<<24 | at(i+1)<<16 | at(i+2)<<8 | at(i+3)
		}
		return at(i+3)<<24 | at(i+2)<<16 | at(i+1)<<8 | at(i)
	}
	valid, invalid := 0, 0
	for i := 0; i < len(text); i += 4 {
		if c := char(i); c >= 0x10ffff || (c >= 0xd800 && c <= 0xdfff) {
			invalid++
		} else {
			valid++
		}
	}
	return unicodeConfidence(char(0) == 0xfeff, valid, invalid)
}

// unicodeConfidence leaves out the answers below confidenceThreshold.
func unicodeConfidence(byteOrderMark bool, valid, invalid int) int {
	switch {
	case invalid == 0 && (byteOrderMark || valid > 3):
		return 100
	case byteOrderMark && valid > invalid*10, invalid == 0 && valid > 0:
		return 80
	}
	return 0
}

type multiByteCharset struct {
	name   string
	common []int32
	// next reads one character from the front of text. size 0 means that the text ends
	// inside it.
	next func(text []byte) (char int32, size int, bad bool)
}

var multiByteCharsets = []multiByteCharset{
	{"shift_jis", commonShiftJIS, nextShiftJIS},
	{"big5", commonBig5, nextBig5},
	{"euc-jp", commonEUCJP, nextEUC},
	{"euc-kr", commonEUCKR, nextEUC},
	{"gb18030", commonGB18030, nextGB18030},
}

func (m *multiByteCharset) confidence(text []byte) int {
	double, common, bad := 0, 0, 0
	for len(text) > 0 {
		char, size, isBad := m.next(text)
		if size == 0 {
			break
		}
		text = text[size:]
		if isBad {
			bad++
		} else if char > 0xff {
			double++
			if _, found := slices.BinarySearch(m.common, char); found {
				common++
			}
		}
		if bad >= 2 && bad*5 >= double {
			return 0
		}
	}
	if (double <= 10 && bad == 0) || double < 20*bad {
		return 0 // chardet says 10 for some of these: far below the threshold
	}
	scale := 90.0 / math.Log(float64(double)/4)
	return min(int(math.Floor(math.Log(float64(common+1))*scale+10)), 100)
}

func nextShiftJIS(text []byte) (int32, int, bool) {
	first := text[0]
	if first <= 0x7f || (first > 0xa0 && first <= 0xdf) {
		return int32(first), 1, false
	}
	if len(text) < 2 {
		return 0, 0, false
	}
	return int32(first)<<8 | int32(text[1]), 2, text[1] < 0x40
}

func nextBig5(text []byte) (int32, int, bool) {
	first := text[0]
	if first <= 0x7f || first == 0xff {
		return int32(first), 1, false
	}
	if len(text) < 2 {
		return 0, 0, false
	}
	second := text[1]
	return int32(first)<<8 | int32(second), 2, second < 0x40 || second == 0x7f || second == 0xff
}

func nextEUC(text []byte) (int32, int, bool) {
	first := text[0]
	if first <= 0x8d {
		return int32(first), 1, false
	}
	if len(text) < 2 {
		return 0, 0, false
	}
	second := text[1]
	char := int32(first)<<8 | int32(second)
	if first != 0x8f {
		return char, 2, second < 0xa1 && (first == 0x8e || (first >= 0xa1 && first <= 0xfe))
	}
	if len(text) < 3 {
		return 0, 0, false
	}
	return char<<8 | int32(text[2]), 3, text[2] < 0xa1
}

func nextGB18030(text []byte) (int32, int, bool) {
	first := text[0]
	if first <= 0x80 {
		return int32(first), 1, false
	}
	if len(text) < 2 {
		return 0, 0, false
	}
	second := text[1]
	char := int32(first)<<8 | int32(second)
	if first == 0xff || (second >= 80 && second <= 0xfe) || (second >= 0x40 && second <= 0x7e) {
		return char, 2, false
	}
	if second < 0x30 || second > 0x39 {
		return char, 2, true
	}
	if len(text) < 3 {
		return 0, 0, false
	}
	if text[2] < 0x81 || text[2] > 0xfe {
		return char, 3, true
	}
	if len(text) < 4 {
		return 0, 0, false
	}
	// A negative number, as in chardet: four-byte characters are not counted as double.
	return char<<16 | int32(text[2])<<8 | int32(text[3]), 4, text[3] < 0x30 || text[3] > 0x39
}

// singleByteCharset is recognized by the most frequent n-grams of its languages: three
// letters in a row, with every run of other characters read as one space.
type singleByteCharset struct {
	name       string
	nameWithC1 string // when the text has bytes 0x80 to 0x9f: the Windows superset
	// byteMap gives the letter that a byte counts as; 0 skips the byte.
	byteMap   [256]byte
	languages [][64]uint32
}

func (s *singleByteCharset) confidence(text []byte) int {
	// The languages an n-gram may belong to, by its low 16 bits: settles most lookups.
	candidates := make([]uint16, 1<<16)
	for l := range s.languages {
		for _, ngram := range s.languages[l] {
			candidates[ngram&0xffff] |= 1 << l
		}
	}
	hits := make([]int, len(s.languages))
	count := 0
	ngram := uint32(0)
	add := func(letter byte) {
		ngram = (ngram<<8 | uint32(letter)) & 0xffffff
		count++
		if languages := candidates[ngram&0xffff]; languages != 0 {
			for l := range s.languages {
				if languages&(1<<l) == 0 {
					continue
				}
				if _, found := slices.BinarySearch(s.languages[l][:], ngram); found {
					hits[l]++
				}
			}
		}
	}
	afterSpace := false
	for _, b := range text {
		letter := s.byteMap[b]
		if letter == 0 {
			continue
		}
		if letter != ' ' || !afterSpace {
			add(letter)
		}
		afterSpace = letter == ' '
	}
	add(' ')
	share := float64(slices.Max(hits)) / float64(count)
	if share > 0.33 {
		return 98
	}
	return int(share * 300)
}
