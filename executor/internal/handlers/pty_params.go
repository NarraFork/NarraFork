package handlers

import "github.com/narrafork/executor/internal/protocol"

// ptySize reads the decoded cols and rows. They are required, but an older caller
// that left one out still gets the old 80x24 default for it.
func ptySize(cols, rows int64, assigned protocol.Assigned) (uint16, uint16) {
	if !assigned["cols"] {
		cols = 80
	}
	if !assigned["rows"] {
		rows = 24
	}
	return uint16(cols), uint16(rows)
}
