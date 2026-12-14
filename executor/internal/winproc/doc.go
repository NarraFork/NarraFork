// Package winproc starts session processes on Windows: on a pseudoconsole
// (ConPTY) for terminals, or with stdout and stderr on one pipe for commands.
// Each process runs in its own job object, assigned before its first
// instruction runs (it is created suspended), so stopping a session stops
// everything it started, including descendants that left its console.
//
// On other platforms the package is empty.
package winproc
