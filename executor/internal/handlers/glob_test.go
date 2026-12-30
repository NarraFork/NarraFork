package handlers

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/bmatcuk/doublestar/v4"
)

func writeGlobFixture(t *testing.T, root string, paths ...string) {
	t.Helper()
	for _, path := range paths {
		abs := filepath.Join(root, filepath.FromSlash(path))
		if err := os.MkdirAll(filepath.Dir(abs), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(abs, nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
}

func assertGlobMatches(t *testing.T, result any, want []string) {
	t.Helper()
	payload := result.(map[string]any)
	got := payload["matches"].([]string)
	sort.Strings(got)
	sort.Strings(want)
	if !reflect.DeepEqual(got, want) || payload["truncated"] != false {
		t.Fatalf("got %#v, want matches %v without truncation", payload, want)
	}
}

func TestGlobLeadingCurrentDirectoryMatchesGlobWalk(t *testing.T) {
	root := t.TempDir()
	writeGlobFixture(t, root, "main.ts", "other.ts", "main.go", "src/main.go",
		"src/nested/deep.go", "src/.hidden/secret.go", ".hidden/root.go", ".hidden.ts")
	h := New(NewPathGuard([]string{root}), 4096)
	for _, pattern := range []string{"*.ts", "src/*.go", "src/**/*.go", "**/*.go", "missing/*.go", ".hidden/*.go", "{src,missing}/**/*.go"} {
		for _, prefix := range []string{"", "./", "././", "./././"} {
			t.Run(prefix+pattern, func(t *testing.T) {
				for _, dot := range []bool{false, true} {
					want := []string{}
					// Use the former filesystem walker on the canonical relative
					// pattern as the oracle, not Match. GlobWalk with os.DirFS does
					// not consistently accept repeated ./ or ./ before literal dirs.
					err := doublestar.GlobWalk(os.DirFS(root), pattern, func(path string, entry fs.DirEntry) error {
						if !entry.IsDir() && (dot || !hasDotSegment(path)) {
							want = append(want, path)
						}
						return nil
					})
					if err != nil {
						t.Fatal(err)
					}
					for _, candidate := range []string{pattern, prefix + pattern} {
						result, err := h.GlobContext(context.Background(), map[string]any{
							"cwd": root, "pattern": candidate, "dot": dot,
						})
						if err != nil {
							t.Fatal(err)
						}
						assertGlobMatches(t, result, want)
					}
				}
			})
		}
	}
}

func TestGlobLeadingCurrentDirectoryBoundsAndValidation(t *testing.T) {
	root := t.TempDir()
	writeGlobFixture(t, root, "first.go", "second.go", "src/nested/file.go")
	h := New(NewPathGuard([]string{root}), 4096)
	for _, prefix := range []string{"", "./", "././"} {
		for _, limit := range []map[string]any{{"maxResults": 1}, {"maxBytes": 2}} {
			limit["cwd"], limit["pattern"] = root, prefix+"**/*.go"
			result, err := h.GlobContext(context.Background(), limit)
			if err != nil {
				t.Fatal(err)
			}
			payload := result.(map[string]any)
			wantCount := 1
			if limit["maxBytes"] != nil {
				wantCount = 0
			}
			if payload["truncated"] != true || len(payload["matches"].([]string)) != wantCount {
				t.Fatalf("prefix %q: limits not enforced: %#v", prefix, payload)
			}
		}
		ctx := &checkingContext{Context: context.Background(), check: func(n int) error {
			if n >= 6 {
				return context.Canceled
			}
			return nil
		}}
		if _, err := h.GlobContext(ctx, map[string]any{
			"cwd": root, "pattern": prefix + "**/absent.go",
		}); !errors.Is(err, context.Canceled) {
			t.Fatalf("prefix %q: no-match walk ignored cancellation: %v", prefix, err)
		}
		invalidPatterns := []string{"[", "/**/*.go", "//server/share/**/*.go"}
		if runtime.GOOS == "windows" {
			invalidPatterns = append(invalidPatterns, "C:*.go", "C:/root/**/*.go", `\\server\share\**\*.go`)
		}
		for _, invalid := range invalidPatterns {
			if _, err := h.GlobContext(context.Background(), map[string]any{
				"cwd": root, "pattern": prefix + invalid,
			}); err == nil {
				t.Fatalf("accepted invalid pattern %q", prefix+invalid)
			}
		}
		// Parent segments must not be cleaned into an otherwise matching path.
		for _, pattern := range []string{"../*.go", "src/../*.go", "{src/..,src}/../*.go"} {
			result, err := h.GlobContext(context.Background(), map[string]any{
				"cwd": root, "pattern": prefix + pattern,
			})
			if err != nil {
				t.Fatal(err)
			}
			assertGlobMatches(t, result, []string{})
		}
	}
}

func TestGlobPrunesUnrelatedDeepTrees(t *testing.T) {
	root := t.TempDir()
	writeGlobFixture(t, root, "README.md", "main.ts", "src/main.go", "src/lib/util.go")
	for _, prefix := range []string{"node_modules", "src/unrelated", "src/lib/unrelated"} {
		writeGlobFixture(t, root, prefix+strings.Repeat("/deep", 64)+"/file.go")
	}
	h := New(NewPathGuard([]string{root}), 4096)
	for _, tc := range []struct {
		pattern string
		want    []string
	}{
		{"README.md", []string{"README.md"}},
		{"*.ts", []string{"main.ts"}},
		{"./*.ts", []string{"main.ts"}},
		{"././src/*.go", []string{"src/main.go"}},
		{"src/*.go", []string{"src/main.go"}},
		{"s?c/*.go", []string{"src/main.go"}},
		{"src/lib/*.go", []string{"src/lib/util.go"}},
		{"src/missing/*.go", []string{}},
		{"src", []string{"src"}},
	} {
		t.Run(tc.pattern, func(t *testing.T) {
			// Deterministically fail if unrelated descendants are enumerated, even
			// on privileged runners where chmod cannot make a directory unreadable.
			ctx := &checkingContext{Context: context.Background(), check: func(n int) error {
				if n > 40 {
					return context.Canceled
				}
				return nil
			}}
			result, err := h.GlobContext(ctx, map[string]any{
				"cwd": root, "pattern": tc.pattern, "includeDirectories": true,
			})
			if err != nil {
				t.Fatalf("shallow glob entered unrelated tree: %v (checks=%d)", err, ctx.checks)
			}
			assertGlobMatches(t, result, tc.want)
		})
	}
}

func TestGlobPrunesUnrelatedUnreadableDirectories(t *testing.T) {
	root := t.TempDir()
	writeGlobFixture(t, root, "README.md", "main.ts", "src/main.go", "src/lib/util.go")
	for _, path := range []string{"node_modules", "src/unrelated", "src/lib/unrelated"} {
		dir := filepath.Join(root, filepath.FromSlash(path))
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(dir, 0700) })
		if err := os.Chmod(dir, 0); err != nil {
			t.Fatal(err)
		}
		if _, err := os.ReadDir(dir); !errors.Is(err, fs.ErrPermission) {
			t.Skip("runner can read mode-000 directories; deep-tree test still checks pruning")
		}
	}
	h := New(NewPathGuard([]string{root}), 4096)
	for _, tc := range []struct {
		pattern string
		want    []string
	}{
		{"README.md", []string{"README.md"}},
		{"*.ts", []string{"main.ts"}},
		{"./*.ts", []string{"main.ts"}},
		{"././src/*.go", []string{"src/main.go"}},
		{"src/*.go", []string{"src/main.go"}},
		{"src/lib/*.go", []string{"src/lib/util.go"}},
		{"src", []string{"src"}},
	} {
		t.Run(tc.pattern, func(t *testing.T) {
			result, err := h.GlobContext(context.Background(), map[string]any{
				"cwd": root, "pattern": tc.pattern, "includeDirectories": true,
			})
			if err != nil {
				t.Fatalf("unrelated unreadable directory failed glob: %v", err)
			}
			assertGlobMatches(t, result, tc.want)
		})
	}
	// macOS cannot resolve a directory it may not open, so the search leaves it out.
	if runtime.GOOS == "darwin" {
		return
	}
	// Do not hide genuine I/O errors when the pattern does need the subtree.
	if _, err := h.GlobContext(context.Background(), map[string]any{
		"cwd": root, "pattern": "**/*",
	}); !errors.Is(err, fs.ErrPermission) {
		t.Fatalf("recursive scan should reach unreadable directory: %v", err)
	}
}

func TestGlobComplexPatternsPreserveMatches(t *testing.T) {
	root := t.TempDir()
	writeGlobFixture(t, root,
		"main.go", "src/main.go", "src/other.ts", "src/nested/deep.go",
		"src/nested/deeper/last.go", "src/.hidden/secret.go", ".hidden/root.go",
		".hidden/.nested/secret.go", "pkg/main.go", "tests/main.go",
		"bracket[dir]/main.go", "escaped{dir}/main.go",
	)
	h := New(NewPathGuard([]string{root}), 64*1024)
	for _, pattern := range []string{
		"**", "**/*", "**/*.go", "src/**", "src/**/*.go", "src/**/nested/**/*.go",
		"src/**.go", "[sp]rc/*.go", "{src,{pkg,tests}}/**/*.go",
		"src/{main.go,nested/**/*.go}", "src/{,nested/}*.go", "{**,src}/*.go",
		"src/[!x]*/**/*.go", "src[/]nested/*.go", "src[!x]nested/*.go",
		`src\/nested/*.go`, `bracket\[dir\]/*.go`, `escaped\{dir\}/*.go`,
		".hidden/**/*.go", "src/.hidden/*.go",
	} {
		t.Run(pattern, func(t *testing.T) {
			for _, dot := range []bool{false, true} {
				for _, includeDirs := range []bool{false, true} {
					// Small-fixture oracle uses full-pattern Match, independently of
					// the production pruning logic (never a production full-tree scan).
					want := []string{}
					err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
						if err != nil || path == root {
							return err
						}
						rel, err := filepath.Rel(root, path)
						if err != nil {
							return err
						}
						rel = filepath.ToSlash(rel)
						if !dot && hasDotSegment(rel) {
							return nil
						}
						matched, err := doublestar.Match(pattern, rel)
						if matched && (includeDirs || !entry.IsDir()) {
							want = append(want, rel)
						}
						return err
					})
					if err != nil {
						t.Fatal(err)
					}
					result, err := h.GlobContext(context.Background(), map[string]any{
						"cwd": root, "pattern": pattern, "dot": dot, "includeDirectories": includeDirs,
					})
					if err != nil {
						t.Fatal(err)
					}
					assertGlobMatches(t, result, want)
				}
			}
		})
	}
}

func TestGlobComplexTailKeepsPrefixPruningAndCancellation(t *testing.T) {
	root := t.TempDir()
	writeGlobFixture(t, root, "src/nested/file.go", "node_modules"+strings.Repeat("/deep", 64)+"/file.go")
	h := New(NewPathGuard([]string{root}), 4096)
	for _, pattern := range []string{"src/**/*.go", "src/[a-z]*/*.go", "src/{nested,other}/*.go", `src/\nested/*.go`} {
		t.Run(pattern, func(t *testing.T) {
			ctx := &checkingContext{Context: context.Background(), check: func(n int) error {
				if n > 25 {
					return context.Canceled
				}
				return nil
			}}
			result, err := h.GlobContext(ctx, map[string]any{"cwd": root, "pattern": pattern})
			if err != nil {
				t.Fatalf("complex tail lost safe prefix pruning: %v", err)
			}
			assertGlobMatches(t, result, []string{"src/nested/file.go"})
		})
	}
	ctx := &checkingContext{Context: context.Background(), check: func(n int) error {
		if n >= 12 {
			return context.Canceled
		}
		return nil
	}}
	if _, err := h.GlobContext(ctx, map[string]any{
		"cwd": root, "pattern": "node_modules/**/{missing,absent}.go",
	}); !errors.Is(err, context.Canceled) {
		t.Fatalf("conservative recursive tail ignored cancellation: %v", err)
	}
}

func TestGlobFixedPrefixDoesNotFollowDirectorySymlinks(t *testing.T) {
	root := t.TempDir()
	writeGlobFixture(t, root, "src/nested/file.go")
	requireSymlink(t, filepath.Join(root, "src"), filepath.Join(root, "linked"))
	h := New(NewPathGuard([]string{root}), 4096)
	for _, pattern := range []string{"linked/nested/*.go", "linked/**/*.go", "**/*.go", "./linked/nested/*.go", "././linked/**/*.go", "././**/*.go"} {
		result, err := h.GlobContext(context.Background(), map[string]any{"cwd": root, "pattern": pattern})
		if err != nil {
			t.Fatal(err)
		}
		want := []string{}
		if pattern == "**/*.go" || pattern == "././**/*.go" {
			want = append(want, "src/nested/file.go")
		}
		assertGlobMatches(t, result, want)
	}
}

func TestGlobGuardRulesApplyToNonLinkEntries(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	writeGlobFixture(t, root, "a.go", "secret/hidden.go", "secret/ok.txt", "visible/keep.go")
	writeGlobFixture(t, outside, "outside.go")
	requireSymlink(t, filepath.Join(outside, "outside.go"), filepath.Join(root, "escape.go"))
	requireSymlink(t, outside, filepath.Join(root, "escapedir"))
	requireSymlink(t, filepath.Join(root, "a.go"), filepath.Join(root, "alias.go"))
	rules := []PathRule{
		{Action: RuleAllow, Path: root},
		{Action: RuleDeny, Path: filepath.Join(root, "secret")},
	}
	h := New(NewPathGuardWithRules(rules), 64*1024)
	result, err := h.GlobContext(context.Background(), map[string]any{"cwd": root, "pattern": "**/*"})
	if err != nil {
		t.Fatal(err)
	}
	assertGlobMatches(t, result, []string{"a.go", "alias.go", "visible/keep.go"})
}

func TestGlobStopsAtFirstOverBudgetMatch(t *testing.T) {
	for _, tc := range []struct {
		name        string
		dirs, files int
		limit       string
		value       int
		checks      int
	}{
		// The byte budget includes [] and one JSON string plus its separator.
		{"bytes in one directory", 1, 128, "maxBytes", 2 + len(`"d00/f000.go",`), 30},
		// Every directory has matches, regardless of filesystem enumeration order.
		{"results across directories", 64, 2, "maxResults", 1, 150},
		{"bytes across directories", 64, 2, "maxBytes", 2 + len(`"d00/f000.go",`), 150},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			for dir := range tc.dirs {
				for file := range tc.files {
					writeGlobFixture(t, root, fmt.Sprintf("d%02d/f%03d.go", dir, file))
				}
			}
			ctx := &checkingContext{Context: context.Background(), check: func(n int) error {
				if n > tc.checks {
					return context.DeadlineExceeded
				}
				return nil
			}}
			h := New(NewPathGuard([]string{root}), 64*1024)
			result, err := h.GlobContext(ctx, map[string]any{
				"cwd": root, "pattern": "**/*.go", tc.limit: tc.value,
			})
			if err != nil {
				t.Fatalf("walk continued past %s: %v (checks=%d)", tc.limit, err, ctx.checks)
			}
			payload := result.(map[string]any)
			if len(payload["matches"].([]string)) != 1 || payload["truncated"] != true {
				t.Fatalf("expected one match and truncation, got %#v", payload)
			}
		})
	}
}

func TestGlobConcurrentLimitsAndMatches(t *testing.T) {
	root := t.TempDir()
	var paths []string
	for dir := 0; dir < 24; dir++ {
		for file := 0; file < 4; file++ {
			paths = append(paths, fmt.Sprintf("d%02d/f%d.txt", dir, file))
		}
	}
	writeGlobFixture(t, root, paths...)
	h := New(NewPathGuard([]string{root}), 64*1024)
	// Filling both budgets exactly is not truncation without another match.
	all, err := h.GlobContext(context.Background(), map[string]any{
		"cwd": root, "pattern": "**/*.txt", "maxResults": len(paths),
		"maxBytes": 2 + len(paths)*len(`"d00/f0.txt",`),
	})
	if err != nil {
		t.Fatal(err)
	}
	assertGlobMatches(t, all, paths)
	for i := 0; i < 5; i++ {
		limited, err := h.GlobContext(context.Background(), map[string]any{
			"cwd": root, "pattern": "**/*.txt", "maxResults": 7,
		})
		if err != nil {
			t.Fatal(err)
		}
		payload := limited.(map[string]any)
		if got := len(payload["matches"].([]string)); got != 7 || payload["truncated"] != true {
			t.Fatalf("limit under concurrency: got %d truncated=%v", got, payload["truncated"])
		}
	}
	budget, err := h.GlobContext(context.Background(), map[string]any{
		"cwd": root, "pattern": "**/*.txt", "maxBytes": 30,
	})
	if err != nil {
		t.Fatal(err)
	}
	payload := budget.(map[string]any)
	if got := len(payload["matches"].([]string)); got != 2 || payload["truncated"] != true {
		t.Fatalf("byte budget under concurrency: got %d truncated=%v", got, payload["truncated"])
	}
}

func TestGlobSkipsPrivateRoots(t *testing.T) {
	root := t.TempDir()
	writeGlobFixture(t, root, "visible/keep.go", "private/secret.go", ".narrafork/state.json")
	h := New(NewPathGuard([]string{root}), 64*1024)
	h.guard.protectPrivateRoot(filepath.Join(root, "private"))
	h.guard.protectPrivateRoot(filepath.Join(root, ".narrafork"))
	result, err := h.GlobContext(context.Background(), map[string]any{"cwd": root, "pattern": "**/*"})
	if err != nil {
		t.Fatal(err)
	}
	assertGlobMatches(t, result, []string{"visible/keep.go"})
}

func canonicalTempDir(t *testing.T) string {
	t.Helper()
	dir, err := canonicalGuardPath(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

// A build or package install may delete a directory between the moment it is seen
// and the moment it is opened. Remove one at every cancellation check in turn.
func TestGlobSkipsDirectoryRemovedDuringSearch(t *testing.T) {
	h := New(NewPathGuard(nil), 64*1024)
	for removeAt := 1; ; removeAt++ {
		root := canonicalTempDir(t)
		writeGlobFixture(t, root, "gone/deep/file.go", "keep/keep.go")
		removed := false
		ctx := &checkingContext{Context: context.Background(), check: func(n int) error {
			if n == removeAt {
				removed = true
				// Windows may refuse while the search holds the directory open.
				_ = os.RemoveAll(filepath.Join(root, "gone"))
			}
			return nil
		}}
		result, err := h.GlobContext(ctx, map[string]any{"cwd": root, "pattern": "**/*.go"})
		if err != nil {
			t.Fatalf("directory removed at check %d failed the search: %v", removeAt, err)
		}
		if matches := result.(map[string]any)["matches"].([]string); !slices.Contains(matches, "keep/keep.go") {
			t.Fatalf("directory removed at check %d lost other results: %v", removeAt, matches)
		}
		if !removed {
			if removeAt < 5 {
				t.Fatalf("search made only %d checks", removeAt-1)
			}
			return
		}
	}
}

func TestGlobOnlyRootErrorsFailTheSearch(t *testing.T) {
	root := canonicalTempDir(t)
	writeGlobFixture(t, root, "file")
	w := &globWalk{guard: NewPathGuard(nil), parent: t.Context(), pattern: "**"}
	for _, dir := range []string{filepath.Join(root, "missing"), filepath.Join(root, "file")} {
		if listing := w.list(t.Context(), globDir{dir: dir, relative: "child", depth: 1}, nil); listing.err != nil {
			t.Fatalf("subdirectory %q failed the search: %v", dir, listing.err)
		}
		if listing := w.list(t.Context(), globDir{dir: dir}, nil); listing.err == nil {
			t.Fatalf("root %q was silently skipped", dir)
		}
	}
}

func TestGlobSkipsUnreachableSubdirectories(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("needs Unix permissions and a non-root user")
	}
	root := canonicalTempDir(t)
	writeGlobFixture(t, root, "listed/child/b.go", "open/d.go")
	// Its entries can be named but not entered.
	listed := filepath.Join(root, "listed")
	if err := os.Chmod(listed, 0400); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(listed, 0700) })
	h := New(NewPathGuard([]string{root}), 64*1024)
	result, err := h.GlobContext(context.Background(), map[string]any{"cwd": root, "pattern": "**/*.go"})
	if err != nil {
		t.Fatal(err)
	}
	assertGlobMatches(t, result, []string{"open/d.go"})
}

func TestGlobResultsDoNotDependOnScheduling(t *testing.T) {
	root := canonicalTempDir(t)
	var paths []string
	for dir := range 80 {
		for file := range 3 {
			paths = append(paths, fmt.Sprintf("d%02d/sub/f%d.txt", dir, file))
		}
	}
	writeGlobFixture(t, root, paths...)
	// Equal times leave the order to the walk itself.
	same := time.Unix(1700000000, 0)
	for _, path := range paths {
		if err := os.Chtimes(filepath.Join(root, filepath.FromSlash(path)), same, same); err != nil {
			t.Fatal(err)
		}
	}
	h := New(NewPathGuard([]string{root}), 64*1024)
	for _, limits := range []map[string]any{{"maxResults": 1000}, {"maxResults": 50}, {"maxBytes": 500}} {
		params := map[string]any{"cwd": root, "pattern": "**/*.txt"}
		maps.Copy(params, limits)
		var first []string
		for run := range 20 {
			result, err := h.GlobContext(context.Background(), params)
			if err != nil {
				t.Fatal(err)
			}
			matches := result.(map[string]any)["matches"].([]string)
			if run == 0 {
				first = matches
			} else if !slices.Equal(first, matches) {
				t.Fatalf("%v: run %d returned %v, first run returned %v", limits, run, matches, first)
			}
		}
	}
}

func TestGlobResolvesOpenedDirectory(t *testing.T) {
	base := canonicalTempDir(t)
	first, second := filepath.Join(base, "first"), filepath.Join(base, "second")
	writeGlobFixture(t, first, "a.go")
	writeGlobFixture(t, second, "b.go")
	f, err := os.Open(first)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	w := &globWalk{guard: NewPathGuard([]string{first, second})}
	if dir, err := w.resolveOpened(f, first); err != nil || dir != first {
		t.Fatalf("opened directory: dir=%q err=%v", dir, err)
	}
	if dir, err := w.resolveOpened(f, second); err == nil {
		t.Fatalf("another directory resolved to %q", dir)
	}
	link := filepath.Join(base, "link")
	requireSymlink(t, first, link)
	if dir, err := w.resolveOpened(f, link); err != nil || dir != first {
		t.Fatalf("link to the opened directory: dir=%q err=%v", dir, err)
	}
	w.guard = NewPathGuard([]string{second})
	if dir, err := w.resolveOpened(f, link); err == nil {
		t.Fatalf("directory outside the rules resolved to %q", dir)
	}
}

func TestGlobUnreadableDirectoryDoesNotHideLimitedResults(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("needs Unix permissions and a non-root user")
	}
	root := canonicalTempDir(t)
	writeGlobFixture(t, root, "closed/a.go", "open/deep/b.go", "open/deep/c.go")
	closed := filepath.Join(root, "closed")
	if err := os.Chmod(closed, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(closed, 0700) })
	h := New(NewPathGuard([]string{root}), 64*1024)
	result, err := h.GlobContext(context.Background(), map[string]any{"cwd": root, "pattern": "**/*.go", "maxResults": 1})
	if err != nil || result.(map[string]any)["truncated"] != true {
		t.Fatalf("limited search: result=%v err=%v", result, err)
	}
	// macOS cannot resolve a directory it may not open, so the search leaves it out.
	if runtime.GOOS == "darwin" {
		return
	}
	if _, err := h.GlobContext(context.Background(), map[string]any{"cwd": root, "pattern": "**/*.go"}); !errors.Is(err, fs.ErrPermission) {
		t.Fatalf("complete search should report the unreadable directory: %v", err)
	}
}
