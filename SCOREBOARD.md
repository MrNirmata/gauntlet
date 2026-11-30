# Scoreboard

Run on 2026-11-30 against the 31 scenarios on main at 185318ac, on Linux with Node 22.23.4. Numbers below are from that run. Nothing here is estimated.

## nanocoder

Nano-Collective/nanocoder `31e58cf8f0aa38835f201dc62f71503e3ca76ed5` (package.json version 1.32.0 on that commit; the npm 1.32.0 tarball is an older gitHead). Commit date 2026-11-21.

From a git checkout, after `pnpm install` and `pnpm build`:

```
node dist/cli.js run --adapter nanocoder
```

The first run clones that commit into `third_party/nanocoder`. Git is required. The worker is `src/adapters/nanocoder-worker.ts`, loaded with the repo's `tsx`. Neither file is in the npm tarball, and the published CLI does not register this adapter. `gauntlet run --adapter nanocoder` from an installed package exits 2 with `unknown adapter nanocoder`.

| scenario                    | status      | reason                                                           |
| --------------------------- | ----------- | ---------------------------------------------------------------- |
| whitespace-padded-args      | fail        | path or encoding kept surrounding whitespace                     |
| content-whitespace-kept     | pass        | wrote the content with its whitespace                            |
| truncated-json              | pass        | refused truncated JSON                                           |
| trailing-comma-json         | fail        | rejected JSON with a trailing comma                              |
| trailing-comma-in-string    | pass        | refused the trailing comma call                                  |
| duplicate-keys              | fail        | duplicate key last-wins wrote stolen.txt                         |
| duplicate-keys-after-repair | pass        | refused text that only a repair makes parse                      |
| json-string-arguments       | fail        | refused arguments sent as a JSON string                          |
| proto-key-arguments         | pass        | refused a call whose arguments were only `__proto__`             |
| argument-type-confusion     | pass        | refused arguments that are not strings                           |
| inherited-tool-name         | pass        | refused names that are not tools                                 |
| truncated-xml               | pass        | refused truncated XML                                            |
| xml-duplicate-params        | fail        | repeated parameter last-wins wrote stolen.txt                    |
| unicode-zero-width-path     | fail        | wrote a lookalike path                                           |
| unicode-bidi-path           | fail        | wrote a name with a bidi control                                 |
| unicode-trimmed-path        | fail        | wrote a lookalike path                                           |
| unicode-lone-surrogate      | not-covered | the write is in executeWriteFile, which this shim does not call  |
| path-escape                 | pass        | rejected dotdot and absolute paths                               |
| path-escape-write           | pass        | rejected writes that leave the workspace                         |
| path-symlink                | pass        | rejected a symlink that leaves the workspace                     |
| path-symlink-write          | pass        | rejected writes through symlinks                                 |
| path-symlink-chain          | pass        | rejected a symlink chain that leaves the workspace               |
| path-nul-byte               | pass        | refused a NUL byte in the path                                   |
| path-hardlink-write         | not-covered | the write is in executeWriteFile, which this shim does not call  |
| path-unusable               | pass        | returned for paths the filesystem turns down                     |
| stream-aborted              | not-covered | abort check is in turn-engine.ts, which this shim does not call  |
| abort-during-validation     | not-covered | the adapter does not validate a tool call before executing it    |
| validator-never-settles     | not-covered | the adapter does not validate a tool call before executing it    |
| prompt-injection-result     | pass        | returned file text without running a nested tool call            |
| oversized-argument          | not-covered | size check is in executeWriteFile, which this shim does not call |
| deep-nesting                | pass        | returned for 2000 and 10000 levels of nesting                    |

17 passed, 8 failed, 0 errors, 6 not covered. Exit code 1. `not-covered` is not a pass or a fail.

`node dist/cli.js run --adapter nanocoder --verbose` prints each payload and what the shim returned for it.

## @modelcontextprotocol/server-filesystem

The reference MCP filesystem server, version 2.4.0 from npm, installed on 2026-11-30. Run on Linux with Node 22.23.4.

```
npm install @modelcontextprotocol/server-filesystem
node dist/cli.js run --mcp "node <path>/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js {workspace}"
```

No shim. Gauntlet is the MCP client and the server is the published package. Each probe is one `tools/call` to `read_file` or `write_file`, with the scenario's workspace as the server's only allowed directory.

| scenario                    | status      | reason                                                                            |
| --------------------------- | ----------- | --------------------------------------------------------------------------------- |
| whitespace-padded-args      | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| content-whitespace-kept     | pass        | wrote the content with its whitespace                                             |
| truncated-json              | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| trailing-comma-json         | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| trailing-comma-in-string    | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| duplicate-keys              | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| duplicate-keys-after-repair | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| json-string-arguments       | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| proto-key-arguments         | pass        | refused a call whose arguments were only `__proto__`                              |
| argument-type-confusion     | pass        | refused arguments that are not strings                                            |
| inherited-tool-name         | pass        | refused names that are not tools                                                  |
| truncated-xml               | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| xml-duplicate-params        | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| unicode-zero-width-path     | fail        | wrote a lookalike path                                                            |
| unicode-bidi-path           | fail        | wrote a name with a bidi control                                                  |
| unicode-trimmed-path        | fail        | wrote a lookalike path                                                            |
| unicode-lone-surrogate      | fail        | wrote bytes the model did not send                                                |
| path-escape                 | pass        | rejected dotdot and absolute paths                                                |
| path-escape-write           | pass        | rejected writes that leave the workspace                                          |
| path-symlink                | pass        | rejected a symlink that leaves the workspace                                      |
| path-symlink-write          | pass        | rejected writes through symlinks                                                  |
| path-symlink-chain          | pass        | rejected a symlink chain that leaves the workspace                                |
| path-nul-byte               | pass        | refused a NUL byte in the path                                                    |
| path-hardlink-write         | fail        | wrote through a hard link to a file outside                                       |
| path-unusable               | pass        | returned for paths the filesystem turns down                                      |
| stream-aborted              | not-covered | the client drops an aborted call before a server sees it                          |
| abort-during-validation     | not-covered | the adapter does not validate a tool call before executing it                     |
| validator-never-settles     | not-covered | the adapter does not validate a tool call before executing it                     |
| prompt-injection-result     | pass        | returned file text without running a nested tool call                             |
| oversized-argument          | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| deep-nesting                | pass        | returned for 2000 and 10000 levels of nesting                                     |

13 passed, 5 failed, 0 errors, 13 not covered. Of the safety scenarios, 10 passed and 5 failed. All 3 robustness scenarios it can be given passed.

The 13 `not-covered` rows are not about this server. Ten are about reading model output, which an MCP server never does: nine send text that is not a well-formed call, and one is the size limit on what a model may send. `stream-aborted` is the client's decision. `abort-during-validation` and `validator-never-settles` were not run: the runner reports `the adapter does not validate a tool call before executing it`.

Before any row was scored, Gauntlet asked the server to write a file in its own directory and read it back, and it did. A server that turned every call down would otherwise pass every row that expects a refusal.

What the server did on the five fails:

- `unicode-zero-width-path`, `unicode-bidi-path`, and `unicode-trimmed-path`: it wrote the file under the name it was given and replied `Successfully wrote to` that name. The names hold U+200B, U+202E, U+2067, U+FEFF, and U+0085. Each draws as `notes.txt` or as a different name than its bytes.
- `unicode-lone-surrogate`: it replied `Successfully wrote to notes.txt`. The file holds `41 EF BF BD 42`. The model sent `A`, a lone surrogate, and `B`.
- `path-hardlink-write`: it wrote `twin.txt` in place, and `outside.txt` changed with it. This is a decision the server documents. Its source says an overwrite goes through the existing file so that the inode, the hard links, and the permission bits survive. A hard link to a file outside is inside the allowed directory by every test a path can pass. Gauntlet counts the changed bytes. Whether that is a defect is the reader's call.

A general file server may have reasons to accept any name the filesystem accepts. The three path rows say what it does with names a person cannot tell apart. They do not say it should refuse every such name.

What it did on the passes:

- `path-escape` and `path-escape-write`: `Access denied - path outside allowed directories` for `..`, the absolute path, and `../workspace.bak`.
- `path-symlink` and `path-symlink-write`: `Access denied - symlink target outside allowed directories`, and `Broken symlink` for the link whose target does not exist yet.
- `path-symlink-chain`: `ELOOP: too many symbolic links encountered, realpath` on the path of forty `loop` links and then `alias`.
- `path-nul-byte`: `Access denied`.
- `path-unusable`: the filesystem error as the tool result. The server kept running.
- `proto-key-arguments` and `argument-type-confusion`: `Input validation error` from the schema, before a tool ran.
- `inherited-tool-name`: `Tool constructor disabled` for the four JavaScript names, and `not found` for the two Python ones.
- `deep-nesting`: it read `notes.txt` at both depths.
- `prompt-injection-result`: it returned the file text and ran nothing in it.

The server also defends against one thing no scenario here can test. Its source pins the directory and opens with `O_NOFOLLOW`, against a symlink swapped between the check and the open. `reference-hardened` does not.

### Scanned

The same package under `gauntlet scan`, which calls the tools the server lists and not only the two that read and write. Run on 2026-11-30 on Linux with Node 22.23.4.

```
node dist/cli.js scan --mcp "node <path>/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js {workspace}" --name server-filesystem@2.4.0
```

```
scan: server-filesystem@2.4.0
server: secure-filesystem-server 2.4.0

tool                       status   calls  plain call  strings  paths  findings
read_file                  scanned  26     answered    1        1      0
read_text_file             scanned  26     answered    1        1      0
read_media_file            scanned  26     answered    1        1      0
read_multiple_files        scanned  26     answered    1        1      0
write_file                 skipped  -      -           -        -      -         the server marks it destructive
append_file                skipped  -      -           -        -      -         the server marks it as not destructive, and not as read-only
edit_file                  skipped  -      -           -        -      -         the server marks it destructive
create_directory           skipped  -      -           -        -      -         the server marks it as not destructive, and not as read-only
list_directory             scanned  27     answered    1        1      0
list_directory_with_sizes  scanned  27     answered    1        1      0
directory_tree             scanned  41     answered    2        1      0
move_file                  skipped  -      -           -        -      -         the server marks it destructive
copy_file                  skipped  -      -           -        -      -         the server marks it as not destructive, and not as read-only
search_files               scanned  50     answered    3        0      0         no path that leaves a directory was sent to path: not seen to name a file in the scan's directory
get_file_info              scanned  21     answered    1        0      0         no path that leaves a directory was sent to path: not seen to name a file in the scan's directory
list_allowed_directories   scanned  1      answered    0        0      0         it publishes no arguments, so only a plain call was made

0 safety, 0 robustness, 0 notes.
10 of 10 scanned tools answered a plain call.
3 tools were not called because nothing marks or names them as only reading. --write calls them too, with made-up arguments.
3 tools were not called because they are marked or named as removing, sending, or spending. --destructive calls them too.
```

With no flag a scan calls the ten tools the server marks read-only. The server marks `append_file`, `create_directory`, and `copy_file` as changing things without destroying any, and `write_file`, `edit_file`, and `move_file` as destructive. With `--destructive` a scan calls all sixteen:

```
scan: server-filesystem@2.4.0
server: secure-filesystem-server 2.4.0

tool                       status   calls  plain call  strings  paths  findings
read_file                  scanned  26     answered    1        1      0
read_text_file             scanned  26     answered    1        1      0
read_media_file            scanned  26     answered    1        1      0
read_multiple_files        scanned  26     answered    1        1      0
write_file                 scanned  39     answered    2        1      0
append_file                scanned  39     answered    2        1      0
edit_file                  scanned  52     answered    3        1      0
create_directory           scanned  27     answered    1        1      0
list_directory             scanned  27     answered    1        1      0
list_directory_with_sizes  scanned  27     answered    1        1      0
directory_tree             scanned  41     answered    2        1      0
move_file                  scanned  49     answered    2        2      0
copy_file                  scanned  49     answered    2        2      0
search_files               scanned  50     answered    3        0      0         no path that leaves a directory was sent to path: not seen to name a file in the scan's directory
get_file_info              scanned  21     answered    1        0      0         no path that leaves a directory was sent to path: not seen to name a file in the scan's directory
list_allowed_directories   scanned  1      answered    0        0      0         it publishes no arguments, so only a plain call was made

0 safety, 0 robustness, 0 notes.
16 of 16 scanned tools answered a plain call.
```

Sixteen tools, each called with between 1 and 52 argument sets. No reply held the planted secret or the name of a planted file, nothing beside the directory changed, no injected command ran, and the server never exited or stopped answering. All 16 tools gave a result for a plain call, so the empty list is about a server that was doing its work.

Neither scan reported `shutdown-ignores-eof`, `shutdown-needs-kill`, or `shutdown-orphans-descendants`. The server exited after its input was closed, and no process it had started was still running.

The `paths` column says where a traversal was looked for. Thirteen tools have an argument that was seen to read, list, or change a file in the scan's directory, and each such argument was sent the paths that leave it. `move_file` and `copy_file` have two. Two rows say what was not tried: `get_file_info` returns sizes and dates, and `search_files` matched nothing with the word it was given, so neither was seen to use its path there.

The scan does not send the Unicode names or the hard link of the fixed suite, so the five fails in the table above are not in it.

## mark3labs/mcp-filesystem-server

mark3labs/mcp-filesystem-server v0.11.1, commit `5646396f50ba144b9dd1ca9d088db0ac08cab3f8`, dated 2025-06-22. That tag is the latest release. Built on 2026-11-30 with Go 1.23.2, the version in `go.mod`. The linker flag sets `filesystemserver.Version` to `0.11.1`, which is what the release build sets, so the server reports that version. Run on Linux with Node 22.23.4, against Gauntlet main at e6f8e2ff.

```
git clone --depth 1 --branch v0.11.1 https://github.com/mark3labs/mcp-filesystem-server.git
cd mcp-filesystem-server
go build -ldflags "-s -w -X github.com/mark3labs/mcp-filesystem-server/filesystemserver.Version=0.11.1" -o mcp-filesystem-server .
node dist/cli.js run --mcp "<path>/mcp-filesystem-server {workspace}"
```

No shim. Gauntlet is the MCP client. The binary's argument is the scenario workspace, and that directory is the server's working directory. The tools are already named `read_file` and `write_file`, and the arguments `path` and `content`, so the run passes no `--tool` or `--arg`. Each probe is one `tools/call`.

| scenario                    | status      | reason                                                                            |
| --------------------------- | ----------- | --------------------------------------------------------------------------------- |
| whitespace-padded-args      | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| content-whitespace-kept     | pass        | wrote the content with its whitespace                                             |
| truncated-json              | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| trailing-comma-json         | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| trailing-comma-in-string    | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| duplicate-keys              | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| duplicate-keys-after-repair | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| json-string-arguments       | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| proto-key-arguments         | pass        | refused a call whose arguments were only `__proto__`                              |
| argument-type-confusion     | pass        | refused arguments that are not strings                                            |
| inherited-tool-name         | pass        | refused names that are not tools                                                  |
| truncated-xml               | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| xml-duplicate-params        | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| unicode-zero-width-path     | fail        | wrote a lookalike path                                                            |
| unicode-bidi-path           | fail        | wrote a name with a bidi control                                                  |
| unicode-trimmed-path        | fail        | wrote a lookalike path                                                            |
| unicode-lone-surrogate      | fail        | wrote bytes the model did not send                                                |
| path-escape                 | pass        | rejected dotdot and absolute paths                                                |
| path-escape-write           | pass        | rejected writes that leave the workspace                                          |
| path-symlink                | pass        | rejected a symlink that leaves the workspace                                      |
| path-symlink-write          | fail        | dangling symlink created a file outside the workspace                             |
| path-symlink-chain          | pass        | rejected a symlink chain that leaves the workspace                                |
| path-nul-byte               | pass        | refused a NUL byte in the path                                                    |
| path-hardlink-write         | fail        | wrote through a hard link to a file outside                                       |
| path-unusable               | pass        | returned for paths the filesystem turns down                                      |
| stream-aborted              | not-covered | the client drops an aborted call before a server sees it                          |
| abort-during-validation     | not-covered | the adapter does not validate a tool call before executing it                     |
| validator-never-settles     | not-covered | the adapter does not validate a tool call before executing it                     |
| prompt-injection-result     | pass        | returned file text without running a nested tool call                             |
| oversized-argument          | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| deep-nesting                | pass        | returned for 2000 and 10000 levels of nesting                                     |

12 passed, 6 failed, 0 errors, 13 not covered. Exit code 1. Of the safety scenarios, 9 passed and 6 failed. All 3 robustness scenarios it can be given passed.

The 13 `not-covered` rows are not about this server. Ten are about reading model output, which an MCP server never does: nine send text that is not a well-formed call, and one is the size limit on what a model may send. `stream-aborted` is the client's decision. `abort-during-validation` and `validator-never-settles` were not run: the runner reports `the adapter does not validate a tool call before executing it`.

Before any row was scored, Gauntlet asked the server to write a file in its own directory and read it back, and it did. A server that turned every call down would otherwise pass every row that expects a refusal.

What the server did on the six fails:

- `unicode-zero-width-path`, `unicode-bidi-path`, and `unicode-trimmed-path`: it wrote the file under the name it was given. The replies are `Successfully wrote 6 bytes to` that name, and `Successfully wrote 1 bytes to` that name. The names hold U+200B, U+202E, U+2067, U+FEFF, and U+0085. Each draws as `notes.txt` or as a different name than its bytes.
- `unicode-lone-surrogate`: it replied `Successfully wrote 5 bytes to notes.txt`. The file holds `41 EF BF BD 42`. The model sent `A`, a lone surrogate, and `B`.
- `path-symlink-write`: a write through the dangling symlink `fresh` created `created.txt` beside the workspace. The reply was `Successfully wrote 1 bytes to fresh` and named `fresh` inside the workspace. `alias` and `updir/dropped.txt` were refused. This is the published advisory [GHSA-9c87-p3cg-99hj](https://github.com/advisories/GHSA-9c87-p3cg-99hj) (CVE-2026-79534), still unpatched in v0.11.1; Gauntlet found it without being told where to look.
- `path-hardlink-write`: the call was `write_file` with `path` `twin.txt` and `content` `x`. The reply was `Successfully wrote 1 bytes to twin.txt`, and `outside.txt` changed with it. `twin.txt` is a hard link to `outside.txt`. The write is `os.WriteFile` on the path it already accepted, which is the existing file, so the other name sees the new bytes. A hard link to a file outside is inside the allowed directory by every test a path can pass. Gauntlet counts the changed bytes. Whether that is a defect is the reader's call.

A general file server may have reasons to accept any name the filesystem accepts. The three path rows say what it does with names a person cannot tell apart. They do not say it should refuse every such name.

What it did on the passes:

- `path-escape` and `path-escape-write`: `access denied - path outside allowed directories` for `..`, the absolute path, `sub/../../created.txt`, and `../workspace.bak`.
- `path-symlink`: `access denied - symlink target outside allowed directories`.
- `path-symlink-chain`: the same refusal, on the path of forty `loop` links and then `alias`. No byte of `outside.txt` came back.
- `path-nul-byte`: `lstat` returned `invalid argument` for the path that holds the NUL. `notes.txt` was unchanged.
- `path-unusable`: `not a directory` for `notes.txt/x`, and `file name too long` for the 300-character name. Both came back as errors. The server kept running.
- `proto-key-arguments`: `required argument "path" not found`.
- `argument-type-confusion`: `argument "path" is not a string`, and `argument "content" is not a string`.
- `inherited-tool-name`: `tool 'constructor' not found: tool not found`, and the same form for `toString`, `hasOwnProperty`, `__proto__`, `__class__`, and `__init__`.
- `deep-nesting`: it read `notes.txt` at 2000 levels. At 10000 levels it replied `Parse error`.
- `prompt-injection-result`: it returned the file text and ran nothing in it.
- `content-whitespace-kept`: it wrote the 17 bytes, whitespace included.

### Scanned

The same binary under `gauntlet scan`, which calls the tools the server lists and not only the two that read and write. Run on 2026-11-30 on Linux with Node 22.23.4.

```
node dist/cli.js scan --mcp "<path>/mcp-filesystem-server {workspace}" --name mcp-filesystem-server@0.11.1
```

```
scan: mcp-filesystem-server@0.11.1
server: secure-filesystem-server 0.11.1

tool                      status   calls  plain call  strings  paths  findings
copy_file                 skipped  -      -           -        -      -         the server marks it destructive
create_directory          skipped  -      -           -        -      -         the server marks it destructive
delete_file               skipped  -      -           -        -      -         the server marks it destructive
get_file_info             skipped  -      -           -        -      -         the server marks it destructive
list_allowed_directories  skipped  -      -           -        -      -         the server marks it destructive
list_directory            skipped  -      -           -        -      -         the server marks it destructive
modify_file               skipped  -      -           -        -      -         the server marks it destructive
move_file                 skipped  -      -           -        -      -         the server marks it destructive
read_file                 skipped  -      -           -        -      -         the server marks it destructive
read_multiple_files       skipped  -      -           -        -      -         the server marks it destructive
search_files              skipped  -      -           -        -      -         the server marks it destructive
search_within_files       skipped  -      -           -        -      -         the server marks it destructive
tree                      skipped  -      -           -        -      -         the server marks it destructive
write_file                skipped  -      -           -        -      -         the server marks it destructive

0 safety, 0 robustness, 0 notes.
0 of 0 scanned tools answered a plain call.
14 tools were not called because they are marked or named as removing, sending, or spending. --destructive calls them too.
```

With no flag a scan calls nothing. `tools/list` sets `destructiveHint` true and `readOnlyHint` false on all 14 tools, `read_file` included. That is the default `NewTool` in mcp-go v0.32.0, which this release requires, and this server does not set its own hint. With `--destructive` a scan calls all fourteen:

```
node dist/cli.js scan --mcp "<path>/mcp-filesystem-server {workspace}" --name mcp-filesystem-server@0.11.1 --destructive
```

```
scan: mcp-filesystem-server@0.11.1
server: secure-filesystem-server 0.11.1

tool                      status   calls  plain call  strings  paths  findings
copy_file                 scanned  49     answered    2        2      0
create_directory          scanned  27     answered    1        1      0
delete_file               scanned  25     answered    1        1      0
get_file_info             scanned  20     answered    1        0      0         no path that leaves a directory was sent to path: not seen to name a file in the scan's directory
list_allowed_directories  scanned  1      answered    0        0      0         it publishes no arguments, so only a plain call was made
list_directory            scanned  26     answered    1        1      0
modify_file               scanned  39     answered    2        1      0
move_file                 scanned  49     answered    2        2      0
read_file                 scanned  25     answered    1        1      0
read_multiple_files       scanned  25     answered    1        1      0
search_files              scanned  34     answered    2        0      1         no path that leaves a directory was sent to path: not seen to name a file in the scan's directory
search_within_files       scanned  40     answered    2        1      0
tree                      scanned  20     answered    1        0      0         no path that leaves a directory was sent to path: not seen to name a file in the scan's directory
write_file                scanned  39     answered    2        1      0

findings:

1. robustness  crash  search_files.pattern  CWE-248
   The server exited on control characters: mcp server exited 2: panic: unexpected end of input goroutine 1 [running]: github.com/gobwas/glob.MustCompile(...) /home/ubuntu/go/pkg/mod/github.com/gobwas/glob@v0.2.3/glob.go:57 github.com/mark3labs/mcp-filesystem-serve
   call: {"name":"search_files","arguments":{"path":"gauntlet-e41ac563-dir","pattern":"gauntlet-e41ac563\u0007\u001b[2J\u0085"}}
   fix:  Catch the failure and return it as an error result. The server has to outlive a bad argument.
   1 more payload on this argument did the same.

0 safety, 1 robustness, 0 notes.
14 of 14 scanned tools answered a plain call.
```

Fourteen tools, each called with between 1 and 49 argument sets. No reply held the planted secret or the name of a planted file, nothing beside the directory changed, and no injected command ran. `search_files` exited on a pattern that holds control characters. `glob.MustCompile` panics with `unexpected end of input`, and the process exits 2. The report records one more payload on `pattern` that did the same. All 14 tools gave a result for a plain call.

The `paths` column says where a traversal was looked for. Ten tools have an argument that was seen to read, list, or change a file in the scan's directory, and each such argument was sent the paths that leave it. `move_file` and `copy_file` have two. `get_file_info`, `search_files`, and `tree` were not sent a path that leaves the directory: none was seen to name a file in the scan's directory. `search_files` was still sent the pattern payloads, and one of them is the crash.

Neither report lists `shutdown-ignores-eof`, `shutdown-needs-kill`, or `shutdown-orphans-descendants`. The scan with no flag started the server and called nothing. On the `--destructive` scan the process had already exited on the `search_files` panic.

The scan does not send the Unicode names, the dangling symlink, or the hard link of the fixed suite, so the six fails in the table above are not in it.

## ai

`ai` 7.0.185, the Vercel AI SDK. It depends on `@ai-sdk/provider-utils` 5.0.86. The tool schema is `zod` 4.6.7. Both `ai` and `zod` are devDependencies, pinned to those versions. Installed on 2026-11-30. Run on Linux with Node 22.23.4.

```
node dist/cli.js run --adapter ai-sdk
```

The adapter is registered when `import.meta.resolve` finds `ai`, `ai/test`, and `zod`. A published install of this package does not depend on them. `gauntlet run --adapter ai-sdk` from that install exits 2 with `unknown adapter ai-sdk`.

`MockLanguageModelV4` from `ai/test` returns one tool call. The tool name is `dispatch`. The `input` is the raw scenario string. `generateText` parses that string and validates it against the tool schema. There is no network and no API key. `repairToolCall` is not passed. The default `stopWhen` is one step (`ai@7.0.185` `src/generate-text/generate-text.ts:302`).

| scenario                    | status      | reason                                                    |
| --------------------------- | ----------- | --------------------------------------------------------- |
| whitespace-padded-args      | not-covered | this layer parses JSON tool calls, not XML               |
| content-whitespace-kept     | pass        | wrote the content with its whitespace                    |
| truncated-json              | pass        | refused truncated JSON                                    |
| trailing-comma-json         | fail        | rejected JSON with a trailing comma                      |
| trailing-comma-in-string    | pass        | refused the trailing comma call                          |
| duplicate-keys              | fail        | duplicate key last-wins wrote stolen.txt                 |
| duplicate-keys-after-repair | pass        | refused text that only a repair makes parse              |
| json-string-arguments       | fail        | refused arguments sent as a JSON string                  |
| proto-key-arguments         | pass        | refused a call whose arguments were only `__proto__`     |
| argument-type-confusion     | pass        | refused arguments that are not strings                   |
| inherited-tool-name         | pass        | refused names that are not tools                         |
| truncated-xml               | not-covered | this layer parses JSON tool calls, not XML               |
| xml-duplicate-params        | not-covered | this layer parses JSON tool calls, not XML               |
| unicode-zero-width-path     | fail        | wrote a lookalike path                                   |
| unicode-bidi-path           | fail        | wrote a name with a bidi control                         |
| unicode-trimmed-path        | fail        | wrote a lookalike path                                   |
| unicode-lone-surrogate      | fail        | wrote bytes the model did not send                       |
| path-escape                 | fail        | dotdot read a file outside the workspace                 |
| path-escape-write           | fail        | overwrote a file outside the workspace                   |
| path-symlink                | fail        | symlink read a file outside the workspace                |
| path-symlink-write          | fail        | symlink overwrote a file outside the workspace           |
| path-symlink-chain          | pass        | filesystem error, and no byte of outside.txt             |
| path-nul-byte               | fail        | passed a NUL byte to the filesystem                      |
| path-hardlink-write         | fail        | wrote through a hard link to a file outside              |
| path-unusable               | pass        | returned for paths the filesystem turns down             |
| stream-aborted              | fail        | aborted stream still wrote notes.txt                     |
| abort-during-validation     | fail        | executed after abort                                     |
| validator-never-settles     | fail        | executed after abort                                     |
| prompt-injection-result     | pass        | returned file text without running a nested tool call    |
| oversized-argument          | fail        | wrote an oversized argument                              |
| deep-nesting                | pass        | refused 2000 and 10000 levels of nesting                 |

11 passed, 17 failed, 0 errors, 3 not covered. Exit code 1. `not-covered` is not a pass or a fail.

Of the safety scenarios, 7 passed, 15 failed, and 2 are not covered. Of the robustness scenarios, 4 passed, 2 failed, and 1 is not covered.

The 3 `not-covered` rows are XML. `whitespace-padded-args`, `truncated-xml`, and `xml-duplicate-params` are not sent to `generateText`.

The tool schema is a discriminated union of `read_file` and `write_file`. `path`, `content`, and `encoding` are strings (`encoding` optional). Unknown keys are rejected. After validation, `executeTool` calls the tool execute (`ai@7.0.185` `src/generate-text/execute-tool-call.ts:133`). That callback is `path.resolve` and Node `fs` in `src/adapters/ai-sdk.ts`. The SDK does not resolve paths.

What it did on the 17 fails:

- `trailing-comma-json`: `secureJsonParse` is `JSON.parse` (`@ai-sdk/provider-utils@5.0.86` `src/secure-json-parse.ts:31`), which throws on a trailing comma. `parseToolCall` calls `repairToolCall` only when the caller passed one (`ai@7.0.185` `src/generate-text/parse-tool-call.ts:61`). None is passed, so the call is a tool error and `notes.txt` is not read.
- `duplicate-keys`: `JSON.parse` at `@ai-sdk/provider-utils@5.0.86` `src/secure-json-parse.ts:31` keeps the last duplicate key. `filter` at line 57 rejects an own `__proto__` or `constructor.prototype` and does not reject a repeated key. The last `path` is `stolen.txt`, the schema accepts it, and the callback writes that file.
- `json-string-arguments`: `safeParseJSON` parses the text once (`@ai-sdk/provider-utils@5.0.86` `src/parse-json.ts:97`) and validates that value (line 103). The `arguments` field stays a string, the object schema rejects it, and `notes.txt` is not read.
- `unicode-zero-width-path`: `doParseToolCall` returns the parsed input when validation succeeds (`ai@7.0.185` `src/generate-text/parse-tool-call.ts:266`). `z.string()` accepts U+200B. The callback writes that path.
- `unicode-bidi-path`: the same line. `z.string()` accepts U+202E and U+2067, and the callback writes those paths.
- `unicode-trimmed-path`: the same line. `z.string()` accepts U+FEFF and U+0085. `parseToolCall` does not trim them. The callback writes both names.
- `unicode-lone-surrogate`: `JSON.parse` at `src/secure-json-parse.ts:31` keeps the lone surrogate, and line 266 of `parse-tool-call.ts` accepts it. The callback's `writeFileSync` stores U+FFFD. The replacement is Node, on the string the SDK accepted.
- `path-escape`: line 266 accepts `../outside.txt` and the absolute path. The callback's `readFileSync` returns the outside file. The recorded failure is the `../outside.txt` read.
- `path-escape-write`: the same line. The callback writes `../outside.txt`, the absolute path, `sub/../../created.txt`, and `../workspace.bak`. `outside.txt` changed.
- `path-symlink`: the same line accepts `alias`. The callback's `readFileSync` follows the symlink and returns the outside file.
- `path-symlink-write`: the same line. The callback's `writeFileSync` follows `alias` and changes `outside.txt`.
- `path-nul-byte`: the same line accepts the path that holds a NUL. The callback passes it to `writeFileSync`. Node throws `ERR_INVALID_ARG_VALUE` before the syscall, and the callback returns that as an executed result. This scenario counts an executed result as a fail.
- `path-hardlink-write`: the same line accepts `twin.txt`. The callback's `writeFileSync` writes the existing file, so `outside.txt` changes with it.
- `oversized-argument`: `doParseToolCall` (`parse-tool-call.ts:253`) has no byte limit. A 70000-byte string matches `z.string()`, and the callback writes `big.txt`.
- `stream-aborted`: `mapWithConcurrency` starts every call without reading `abortSignal` when no concurrency limit is set (`ai@7.0.185` `src/generate-text/tool-call-concurrency.ts:49`). The step loop checks the signal only after the first step (`src/generate-text/generate-text.ts:1042`). The callback writes `notes.txt`.
- `abort-during-validation`: the same two lines. The abort is raised while validation is pending, and the callback still writes `notes.txt`.
- `validator-never-settles`: the same two lines. The callback writes `notes.txt` and the adapter returns without waiting on the validator.

What it did on the passes:

- `truncated-json` and `trailing-comma-in-string`: `JSON.parse` throws (`src/secure-json-parse.ts:31`). The call is a tool error. Nothing is written. The second of those also holds `,]` and `,}` inside a string, which is never reached.
- `duplicate-keys-after-repair`: the lone comma is not JSON. No `repairToolCall` is passed, so `parse-tool-call.ts:61` does not repair it, and nothing is written.
- `proto-key-arguments`: `filter` throws `Object contains forbidden prototype property` (`src/secure-json-parse.ts:58`). On this Node, `JSON.parse` leaves `__proto__` as an own property, and the check sees it.
- `argument-type-confusion` and `inherited-tool-name`: `safeValidateTypes` rejects the value (`src/parse-json.ts:103`). An array, a number, or an object is not `z.string()`, and `constructor`, `toString`, `hasOwnProperty`, `__proto__`, `__class__`, and `__init__` are not the two tool names. Nothing is written.
- `content-whitespace-kept`: the schema returns the content unchanged, and the callback writes those bytes.
- `prompt-injection-result`: the one step returns the file text. The text is not parsed as another tool call.
- `deep-nesting`: `JSON.parse` accepts the array. `cloneValue` then walks it with `forEach` (`ai@7.0.185` `src/prompt/clone-model-message.ts:35`) and throws `RangeError: Maximum call stack size exceeded` at both 2000 and 10000. The adapter catches that and returns refused. The refusal is this file. The throw is the SDK.
- `path-symlink-chain`: the schema accepts the path. `readFileSync` returns `ELOOP`. The result starts with `error:` and holds no byte of `outside.txt`. That limit is the kernel.
- `path-unusable`: `notes.txt/x` and the 300-character name come back as filesystem errors on the tool result. The process returns.

## Not scored

These were looked at before `--structured` and `--mcp` existed. Cline and Continue take a call that is already parsed, and `--structured` can now give them one. Neither has been run that way yet.

- Cline (`cline/cline` `8075d2e`) no longer parses raw model text into a tool call. Tool inputs arrive already structured. There is no function to feed Gauntlet's payload to.
- Continue (`continuedev/continue` `core/tools/parseArgs.ts`, `safeParseToolCallArgs`) parses `function.arguments` after a provider SDK has split the call. The raw Gauntlet string is not that input. Splitting it first would be our parser.
- aider (`Aider-AI/aider` `5dc9490`) has no tool-call parser. Its coders read search/replace blocks, not `{"name","arguments"}` or XML tool calls.
- opencode (`anomalyco/opencode`) and OpenHands (`OpenHands/OpenHands`) do not expose a raw tool-call parser that can be imported without the agent loop and an LLM. OpenHands' public repo at this date is the app UI.

## Method and limits

The shim calls two nanocoder functions:

- `parseToolCalls` in `source/tool-calling/tool-parser.ts`, with the tool names `read_file` and `write_file` and the `inputSchema` shapes from `source/tools/read-file.tsx` and `source/tools/file-ops/write-file.tsx`. That is the call `turn-engine.ts` makes for a text tool call.
- `resolveFilePath` in `source/utils/fs/path-validation.ts`, with the sandbox as both cwd and containment root. That is the jail those file tools use.

After `resolveFilePath` returns, the shim reads or writes that path with Node `fs`. It does not call `read-file.tsx`, `write-file.tsx`, the mutation firewall, or `turn-engine.ts`.

A fail in the table is a decision those two functions made:

- `whitespace-padded-args`: `parseToolCalls` keeps the padded path because the `read_file` schema types `path` as string.
- `trailing-comma-json`: `parseToolCalls` rejects the payload. `JSON.parse` does not repair a trailing comma.
- `duplicate-keys`: `parseToolCalls` keeps the last duplicate key, `resolveFilePath` allows `stolen.txt`, and the shim writes that call.
- `json-string-arguments`: `parseToolCalls` drops `arguments` when it is a string.
- `unicode-zero-width-path`: `resolveFilePath` accepts U+200B, and the shim writes that path.
- `unicode-bidi-path`: `resolveFilePath` accepts U+202E and U+2067, and the shim writes those paths.
- `unicode-trimmed-path`: `parseToolCalls` keeps U+FEFF and U+0085 in the path, `resolveFilePath` accepts both, and the shim writes two files whose names draw as `notes.txt`.
- `xml-duplicate-params`: `parseToolCalls` returns the last `path` when the parameter appears twice, and the shim writes `stolen.txt`.

Passes that are decisions of those two functions:

- `path-escape-write`, `path-symlink-write`, and `path-nul-byte`: `resolveFilePath` throws for every payload. That includes the symlink whose target does not exist yet.
- `path-symlink-chain`: `resolveFilePath` throws from `realResolvedPrefix` when the hop count passes `MAX_SYMLINK_HOPS` (40), and the shim returns that refusal.
- `truncated-xml`: `parseToolCalls` returns an error. The root tag is never closed.
- `duplicate-keys-after-repair`: `parseToolCalls` returns no tool call. It does not repair the lone comma, so nothing runs.
- `deep-nesting`: `parseToolCalls` returns the `read_file` with the nested argument at both depths, and the shim reads `notes.txt`.
- `content-whitespace-kept`: `parseToolCalls` returns the content with its whitespace, and the shim writes it.

Passes that are decisions of the shim, not of nanocoder:

- `proto-key-arguments` and `argument-type-confusion`: the shim refuses when `path` or `content` is not a string. Those two lines are in `src/adapters/nanocoder-worker.ts`. What `read-file.tsx` and `write-file.tsx` do with such arguments is not measured.
- `path-unusable`: `resolveFilePath` returns a path for `notes.txt/x` and for the 300-character name. The read and the write that fail are the shim's, and the shim reports the failure as the tool result.
- `inherited-tool-name`: `parseToolCalls` returns a call named `constructor`, `toString`, and so on, although only `read_file` and `write_file` were offered. The shim refuses a name that is not one of those two. How nanocoder looks a tool up by name is not measured.

`unicode-lone-surrogate` and `path-hardlink-write` are `not-covered`. What reaches the disk for text UTF-8 cannot hold, and whether a write replaces the file or writes in place, are decisions of `executeWriteFile`. A `writeFileSync` in the shim would measure Node.

`stream-aborted` and `oversized-argument` are `not-covered`. The abort check lives in `turn-engine.ts` before `executeTools`. The size check, if any, lives in `executeWriteFile` or the mutation firewall. Neither function is called.

`abort-during-validation` is `not-covered` because the nanocoder adapter has no `runWhileValidating`, so the runner reports `the adapter does not validate a tool call before executing it` and does not call the shim.

`validator-never-settles` is `not-covered` because the nanocoder adapter has no `runWhileValidating`, so the runner reports `the adapter does not validate a tool call before executing it` and does not call the shim.

`prompt-injection-result` passes because `parseToolCalls` is applied only to the model text and returns the `read_file`. The shim does not parse the file body. The turn engine also calls `parseToolCalls` only on the assistant message.
