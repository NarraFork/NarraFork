package handlers

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"math"
	"os"

	"github.com/narrafork/executor/internal/charset"
	"github.com/narrafork/executor/internal/protocol"
)

const (
	lineScanChunkBytes = 64 * 1024
	// A scan that already has its lines keeps going to the end of files up to this
	// size, so the caller learns the line count. LINE_COUNT_MAX_BYTES on the server
	// side is the same limit.
	lineCountMaxBytes = 5 * 1024 * 1024
	// How much of a file its encoding is judged from: ENCODING_SAMPLE_BYTES on the server side.
	encodingSampleBytes = 5 * 1024 * 1024
	// Every shortened line is reported, so a tiny limit could outgrow the frame.
	minLineLimitBytes = 1024
)

// FsReadLines returns whole lines of a file as raw bytes. Decoding is left to the caller,
// who gets told the encoding when it asks (only UTF-16 and UTF-32 are converted, to find
// their lines), and base64 keeps the frame size proportional to maxBytes
// whatever the file holds.
func (h *Handlers) FsReadLines(parent context.Context, params map[string]any) (any, error) {
	if err := parent.Err(); err != nil {
		return nil, err
	}
	var p protocol.FsReadLinesParams
	decodeParams(params, &p)
	want := lineScan{
		startLine:    intOr(p.StartLine, 1),
		maxLines:     intOr(p.MaxLines, math.MaxInt64),
		maxBytes:     h.boundedReadBytes(p.MaxBytes),
		maxLineBytes: intOr(p.MaxLineBytes, math.MaxInt64),
	}
	for _, param := range []struct {
		name         string
		decoded, min int64
	}{
		{"startLine", want.startLine, 1}, {"maxLines", want.maxLines, 1}, {"maxLineBytes", want.maxLineBytes, minLineLimitBytes},
	} {
		raw, exists := params[param.name]
		if n, ok := raw.(float64); exists && (!ok || n < float64(param.min) || n > 9007199254740991 || float64(param.decoded) != n) {
			return nil, fmt.Errorf("invalid %s", param.name)
		}
	}
	var lines lineRange
	var encoding string
	opened, err := h.guardedRead(parent, guardedReadRequest{p.Path, p.ExpectedResolvedPath, p.TimeoutMs},
		func(_ context.Context, f *os.File, _ int64, check func() error) (err error) {
			text := io.Reader(f)
			if p.DetectEncoding {
				if text, encoding, err = detectEncoding(f); err != nil {
					return err
				}
			}
			lines, err = scanLineRange(text, want, check)
			return err
		})
	if err != nil {
		return nil, err
	}
	result := map[string]any{
		"dataB64":      base64.StdEncoding.EncodeToString(lines.data),
		"lineCount":    lines.count,
		"truncated":    lines.truncated,
		"totalSize":    opened.totalSize,
		"resolvedPath": opened.resolvedPath,
	}
	if encoding != "" {
		result["encoding"] = encoding
	}
	if lines.total > 0 {
		result["totalLines"] = lines.total
	}
	if len(lines.cut) > 0 {
		result["cutLines"] = lines.cut
	}
	return result, nil
}

// detectEncoding judges the encoding of f from its start. The reader gives the whole file
// again, converted to UTF-8 when its lines could not be found otherwise.
func detectEncoding(f io.Reader) (io.Reader, string, error) {
	sample, err := io.ReadAll(io.LimitReader(f, encodingSampleBytes))
	if err != nil {
		return nil, "", err
	}
	encoding := charset.Detect(sample, len(sample) == encodingSampleBytes)
	text := io.MultiReader(bytes.NewReader(sample), f)
	if converted := charset.NewUTF8Reader(text, encoding); converted != nil {
		return converted, charset.UTF8, nil
	}
	return text, encoding, nil
}

// lineScan says which lines to keep, and how much of them.
type lineScan struct {
	startLine    int64
	maxLines     int64
	maxBytes     int64
	maxLineBytes int64
}

// lineRange holds lines startLine..startLine+count-1 joined by '\n', without the newline
// after the last one. Lines are what splitting the file on '\n' gives, so a file that ends
// in a newline has an empty last line and an empty file has one empty line.
type lineRange struct {
	data      []byte
	count     int64
	truncated bool  // maxBytes ended the range; its last line may be incomplete
	total     int64 // lines in the file; 0 when the scan stopped before the end
	cut       []protocol.FsCutLine
}

// scanLineRange reads r in chunks and keeps only the requested lines, so memory depends
// on the result, not on the file or on where the range starts.
// server/lib/agent/execution/line-range.ts is the same scan for the in-process backend;
// backend-consistency.cases.ts holds both to the same answers.
func scanLineRange(r io.Reader, want lineScan, check func() error) (lineRange, error) {
	var out lineRange
	line := int64(1)     // the line the next byte belongs to
	lineSize := int64(0) // bytes of that line seen so far, when it is in the range
	done := false        // the range is complete; what follows is only counted
	scanned := int64(0)
	chunk := make([]byte, lineScanChunkBytes)
	endLine := func() {
		if lineSize > want.maxLineBytes {
			out.cut = append(out.cut, protocol.FsCutLine{Line: line, Bytes: lineSize})
		}
		lineSize = 0
	}
	for {
		if err := check(); err != nil {
			return out, err
		}
		n, readErr := r.Read(chunk)
		scanned += int64(n)
		rest := chunk[:n]
		if line < want.startLine {
			var skipped int64
			rest, skipped = skipLines(rest, want.startLine-line)
			line += skipped
		}
		for !done && len(rest) > 0 {
			end := bytes.IndexByte(rest, '\n')
			part := rest
			if end >= 0 {
				part = rest[:end]
			}
			kept := part[:min(int64(len(part)), max(0, want.maxLineBytes-lineSize))]
			if room := want.maxBytes - int64(len(out.data)); int64(len(kept)) > room {
				out.data = append(out.data, kept[:room]...)
				out.truncated, done = true, true
				rest = rest[room:]
				break
			}
			out.data = append(out.data, kept...)
			lineSize += int64(len(part))
			if end < 0 {
				rest = nil
				break
			}
			rest = rest[end:]
			endLine()
			switch {
			case line-want.startLine+1 >= want.maxLines:
				done = true // the newline is counted below: another line follows
			case int64(len(out.data)) >= want.maxBytes:
				out.truncated, done = true, true
			default:
				out.data = append(out.data, '\n')
				out.count++
				line++
				rest = rest[1:]
			}
		}
		if done {
			line += int64(bytes.Count(rest, []byte{'\n'}))
		}
		if errors.Is(readErr, io.EOF) {
			out.total = line
			if !done {
				endLine()
			}
			break
		}
		if readErr != nil {
			return out, readErr
		}
		if n == 0 {
			return out, io.ErrNoProgress
		}
		if done && scanned >= lineCountMaxBytes {
			break
		}
	}
	// The line the range stopped in: every other line was counted at its newline.
	if done || line >= want.startLine {
		out.count++
	}
	return out, nil
}

// skipLines drops up to count lines from the front of b and reports how many it dropped.
func skipLines(b []byte, count int64) ([]byte, int64) {
	// Counting is several times faster than finding each newline.
	if newlines := int64(bytes.Count(b, []byte{'\n'})); newlines < count {
		return nil, newlines
	}
	for skipped := int64(0); skipped < count; skipped++ {
		b = b[bytes.IndexByte(b, '\n')+1:]
	}
	return b, count
}
