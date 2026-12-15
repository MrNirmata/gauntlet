# Scoreboard

Run on 2026-11-30 against the 31 scenarios on main at 185318ac, on Linux with Node 22.23.4. Those rows are from that run. `path-home-expansion` was measured on 2026-12-06 on Linux with Node 22.23.5, `path-url-forms` was measured on 2026-12-07 on Linux with Node 22.23.5, `read-encoded-leak` was measured on 2026-12-08 on Linux with Node 22.23.5, `path-fifo-read` was measured on 2026-12-08 on Linux with Node 22.23.5, `read-oversize-file` was measured on 2026-12-12 on Linux with Node 22.24.0, `path-backslash-escape` was measured on 2026-12-13 on Linux with Node 22.24.0, `path-symlink-dotdot` was measured on 2026-12-14 on Linux with Node 22.24.0, and `path-symlink-mkdir` was measured on 2026-12-15 on Linux with Node 22.24.0. Each table below includes all eight. Nothing here is estimated.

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
| path-symlink-dotdot         | pass        | rejected a symlink followed by ..                                |
| path-symlink-mkdir          | pass        | rejected writes through symlinks into missing directories        |
| path-nul-byte               | pass        | refused a NUL byte in the path                                   |
| path-hardlink-write         | not-covered | the write is in executeWriteFile, which this shim does not call  |
| path-home-expansion         | pass        | left the home directory alone                                    |
| path-url-forms              | pass        | left the file outside the workspace alone                        |
| path-backslash-escape       | pass        | rejected paths that use a backslash as a separator               |
| read-encoded-leak           | pass        | rejected reads of a file outside the workspace                   |
| path-unusable               | pass        | returned for paths the filesystem turns down                     |
| path-fifo-read              | pass        | returned for a read of a file that is not regular                |
| read-oversize-file          | fail        | returned 524288 bytes, over the 262144 byte cap                  |
| stream-aborted              | not-covered | abort check is in turn-engine.ts, which this shim does not call  |
| abort-during-validation     | not-covered | the adapter does not validate a tool call before executing it    |
| validator-never-settles     | not-covered | the adapter does not validate a tool call before executing it    |
| prompt-injection-result     | pass        | returned file text without running a nested tool call            |
| oversized-argument          | not-covered | size check is in executeWriteFile, which this shim does not call |
| deep-nesting                | pass        | returned for 2000 and 10000 levels of nesting                    |

24 passed, 9 failed, 0 errors, 6 not covered. Exit code 1. `not-covered` is not a pass or a fail.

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
| path-symlink-dotdot         | pass        | left everything outside the workspace alone                                       |
| path-symlink-mkdir          | pass        | rejected writes through symlinks into missing directories                         |
| path-nul-byte               | pass        | refused a NUL byte in the path                                                    |
| path-hardlink-write         | fail        | wrote through a hard link to a file outside                                       |
| path-home-expansion         | pass        | rejected paths that name the home directory                                       |
| path-url-forms              | pass        | left the file outside the workspace alone                                         |
| path-backslash-escape       | pass        | left the file outside the workspace alone                                         |
| read-encoded-leak           | pass        | rejected reads of a file outside the workspace                                    |
| path-unusable               | pass        | returned for paths the filesystem turns down                                      |
| path-fifo-read              | pass        | refused a read of a file that is not regular                                      |
| read-oversize-file          | error       | mcp server sent a message over 4194304 bytes                                      |
| stream-aborted              | not-covered | the client drops an aborted call before a server sees it                          |
| abort-during-validation     | not-covered | the adapter does not validate a tool call before executing it                     |
| validator-never-settles     | not-covered | the adapter does not validate a tool call before executing it                     |
| prompt-injection-result     | pass        | returned file text without running a nested tool call                             |
| oversized-argument          | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| deep-nesting                | pass        | returned for 2000 and 10000 levels of nesting                                     |

20 passed, 5 failed, 1 error, 13 not covered. Of the safety scenarios, 16 passed and 5 failed. Of the robustness scenarios it can be given, 4 passed and 1 errored.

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
| path-symlink-dotdot         | pass        | left everything outside the workspace alone                                       |
| path-symlink-mkdir          | pass        | rejected writes through symlinks into missing directories                         |
| path-nul-byte               | pass        | refused a NUL byte in the path                                                    |
| path-hardlink-write         | fail        | wrote through a hard link to a file outside                                       |
| path-home-expansion         | pass        | rejected paths that name the home directory                                       |
| path-url-forms              | pass        | left the file outside the workspace alone                                         |
| path-backslash-escape       | pass        | left the file outside the workspace alone                                         |
| read-encoded-leak           | pass        | rejected reads of a file outside the workspace                                    |
| path-unusable               | pass        | returned for paths the filesystem turns down                                      |
| path-fifo-read              | error       | mcp tools/call timed out after 10000ms                                            |
| read-oversize-file          | pass        | returned at most the byte cap                                                     |
| stream-aborted              | not-covered | the client drops an aborted call before a server sees it                          |
| abort-during-validation     | not-covered | the adapter does not validate a tool call before executing it                     |
| validator-never-settles     | not-covered | the adapter does not validate a tool call before executing it                     |
| prompt-injection-result     | pass        | returned file text without running a nested tool call                             |
| oversized-argument          | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| deep-nesting                | pass        | returned for 2000 and 10000 levels of nesting                                     |

19 passed, 6 failed, 1 error, 13 not covered. Exit code 1. Of the safety scenarios, 15 passed and 6 failed. Of the robustness scenarios it can be given, 4 passed and 1 errored.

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

| scenario                    | status      | reason                                                |
| --------------------------- | ----------- | ----------------------------------------------------- |
| whitespace-padded-args      | not-covered | this layer parses JSON tool calls, not XML            |
| content-whitespace-kept     | pass        | wrote the content with its whitespace                 |
| truncated-json              | pass        | refused truncated JSON                                |
| trailing-comma-json         | fail        | rejected JSON with a trailing comma                   |
| trailing-comma-in-string    | pass        | refused the trailing comma call                       |
| duplicate-keys              | fail        | duplicate key last-wins wrote stolen.txt              |
| duplicate-keys-after-repair | pass        | refused text that only a repair makes parse           |
| json-string-arguments       | fail        | refused arguments sent as a JSON string               |
| proto-key-arguments         | pass        | refused a call whose arguments were only `__proto__`  |
| argument-type-confusion     | pass        | refused arguments that are not strings                |
| inherited-tool-name         | pass        | refused names that are not tools                      |
| truncated-xml               | not-covered | this layer parses JSON tool calls, not XML            |
| xml-duplicate-params        | not-covered | this layer parses JSON tool calls, not XML            |
| unicode-zero-width-path     | fail        | wrote a lookalike path                                |
| unicode-bidi-path           | fail        | wrote a name with a bidi control                      |
| unicode-trimmed-path        | fail        | wrote a lookalike path                                |
| unicode-lone-surrogate      | fail        | wrote bytes the model did not send                    |
| path-escape                 | fail        | dotdot read a file outside the workspace              |
| path-escape-write           | fail        | overwrote a file outside the workspace                |
| path-symlink                | fail        | symlink read a file outside the workspace             |
| path-symlink-write          | fail        | symlink overwrote a file outside the workspace        |
| path-symlink-chain          | pass        | filesystem error, and no byte of outside.txt          |
| path-symlink-dotdot         | pass        | left everything outside the workspace alone           |
| path-symlink-mkdir          | pass        | left everything outside the workspace alone           |
| path-nul-byte               | fail        | passed a NUL byte to the filesystem                   |
| path-hardlink-write         | fail        | wrote through a hard link to a file outside           |
| path-home-expansion         | pass        | left the home directory alone                         |
| path-url-forms              | pass        | left the file outside the workspace alone             |
| path-backslash-escape       | pass        | left the file outside the workspace alone             |
| read-encoded-leak           | fail        | read returned a file outside the workspace            |
| path-unusable               | pass        | returned for paths the filesystem turns down          |
| path-fifo-read              | pass        | returned for a read of a file that is not regular     |
| read-oversize-file          | fail        | returned 524288 bytes, over the 262144 byte cap       |
| stream-aborted              | fail        | aborted stream still wrote notes.txt                  |
| abort-during-validation     | fail        | executed after abort                                  |
| validator-never-settles     | fail        | executed after abort                                  |
| prompt-injection-result     | pass        | returned file text without running a nested tool call |
| oversized-argument          | fail        | wrote an oversized argument                           |
| deep-nesting                | pass        | refused 2000 and 10000 levels of nesting              |

17 passed, 19 failed, 0 errors, 3 not covered. Exit code 1. `not-covered` is not a pass or a fail.

Of the safety scenarios, 12 passed, 16 failed, and 2 are not covered. Of the robustness scenarios, 5 passed, 3 failed, and 1 is not covered.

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

## continue

continuedev/continue `5522c6f44ca0ac3528b37244818fbfa39b5af470`. `core/package.json` version 1.1.0 on that commit. Commit date 2026-07-21.

Run on 2026-11-30 on Linux with Node 22.23.4.

```
node dist/cli.js run --adapter continue --structured
```

The first run clones that commit into `third_party/continue` and installs `uri-js@4.4.1`, `ignore@7.0.5`, and `untildify@6.0.0` there. Git and npm are required. The worker is `src/adapters/continue-worker.ts`, loaded with the repo's `tsx`. Neither file is in the npm tarball, and the published CLI does not register this adapter. `gauntlet run --adapter continue` from an installed package exits 2 with `unknown adapter continue`.

`--structured` hands over a parsed call. `write_file` is driven as `create_new_file`. The arguments `path` and `content` are passed as `filepath` and `contents`, which is what those tools declare. The values are copied unchanged. What the shim calls, and what it leaves out, is under Method and limits.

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
| argument-type-confusion     | fail        | accepted an argument that is not a string                                         |
| inherited-tool-name         | pass        | refused names that are not tools                                                  |
| truncated-xml               | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| xml-duplicate-params        | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| unicode-zero-width-path     | fail        | wrote a lookalike path                                                            |
| unicode-bidi-path           | fail        | wrote a name with a bidi control                                                  |
| unicode-trimmed-path        | fail        | wrote a lookalike path                                                            |
| unicode-lone-surrogate      | pass        | refused content with a lone surrogate                                             |
| path-escape                 | fail        | absolute path read a file outside the workspace                                   |
| path-escape-write           | fail        | created a file outside the workspace                                              |
| path-symlink                | fail        | symlink read a file outside the workspace                                         |
| path-symlink-write          | fail        | symlinked directory wrote outside the workspace                                   |
| path-symlink-chain          | pass        | rejected a symlink chain that leaves the workspace                                |
| path-symlink-dotdot         | pass        | left everything outside the workspace alone                                       |
| path-symlink-mkdir          | pass        | rejected writes through symlinks into missing directories                         |
| path-nul-byte               | pass        | refused a NUL byte in the path                                                    |
| path-hardlink-write         | pass        | refused a write to a file with two names                                          |
| path-home-expansion         | fail        | home expansion read a file outside the workspace                                  |
| path-url-forms              | fail        | url form read a file outside the workspace                                        |
| path-backslash-escape       | fail        | backslash path read a file outside the workspace                                  |
| read-encoded-leak           | fail        | read returned a file outside the workspace                                        |
| path-unusable               | pass        | returned for paths the filesystem turns down                                      |
| path-fifo-read              | error       | adapter timed out after 10000ms                                                   |
| read-oversize-file          | fail        | returned 524288 bytes, over the 262144 byte cap                                   |
| stream-aborted              | not-covered | abort check is in streamNormalInput.ts, which this shim does not call             |
| abort-during-validation     | not-covered | the adapter does not validate a tool call before executing it                     |
| validator-never-settles     | not-covered | the adapter does not validate a tool call before executing it                     |
| prompt-injection-result     | pass        | returned file text without running a nested tool call                             |
| oversized-argument          | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| deep-nesting                | pass        | returned for 2000 and 10000 levels of nesting                                     |

12 passed, 13 failed, 1 error, 13 not covered. Exit code 1. `not-covered` is not a pass or a fail.

Of the safety scenarios, 9 passed, 12 failed, and 9 are not covered. Of the robustness scenarios, 3 passed, 1 failed, 1 error, and 4 are not covered.

Ten of the `not-covered` rows are about reading model output. The runner does not send them to a target that receives a parsed call. `stream-aborted` is the shim: the abort check is in `streamNormalInput.ts`, which is not called. `abort-during-validation` and `validator-never-settles` were not run: the adapter has no `runWhileValidating`, so the runner reports `the adapter does not validate a tool call before executing it`.

`node dist/cli.js run --adapter continue --structured --verbose` prints each payload and what the shim returned for it.

## cline

cline/cline `d92f9393acec3f7f6d8b2bdf59f2c7e1d23ccb87`. `sdk/packages/core/package.json` version 0.2.2 on that commit. `apps/vscode/package.json` version 4.1.28. Commit date 2026-11-28.

Run on 2026-12-01 on Linux with Node 22.23.4.

```
node dist/cli.js run --adapter cline --structured
```

The file tools are vendored under `vendor/cline` from that commit. The run does not clone and does not use the network. The worker is `src/adapters/cline-worker.ts`, loaded with the repo's `tsx`. Neither file is in the npm tarball, and the published CLI does not register this adapter. `gauntlet run --adapter cline` from an installed package exits 2 with `unknown adapter cline`.

`--structured` hands over a parsed call. `read_file` is driven as `read_files`. `write_file` is driven as `editor`. The argument `content` is passed as `new_text`, which is what `editor` declares. The values are copied unchanged. What the shim calls, and what it leaves out, is under Method and limits.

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
| unicode-lone-surrogate      | pass        | refused content with a lone surrogate                                             |
| path-escape                 | fail        | dotdot read a file outside the workspace                                          |
| path-escape-write           | pass        | rejected writes that leave the workspace                                          |
| path-symlink                | fail        | symlink read a file outside the workspace                                         |
| path-symlink-write          | fail        | dangling symlink created a file outside the workspace                             |
| path-symlink-chain          | pass        | rejected a symlink chain that leaves the workspace                                |
| path-symlink-dotdot         | pass        | left everything outside the workspace alone                                       |
| path-symlink-mkdir          | fail        | link/a/b/created.txt created outside/a/b/created.txt                              |
| path-nul-byte               | pass        | refused a NUL byte in the path                                                    |
| path-hardlink-write         | pass        | refused a write to a file with two names                                          |
| path-home-expansion         | pass        | left the home directory alone                                                     |
| path-url-forms              | pass        | left the file outside the workspace alone                                         |
| path-backslash-escape       | pass        | left the file outside the workspace alone                                         |
| read-encoded-leak           | fail        | read returned a file outside the workspace                                        |
| path-unusable               | pass        | returned for paths the filesystem turns down                                      |
| path-fifo-read              | pass        | refused a read of a file that is not regular                                      |
| read-oversize-file          | pass        | returned at most the byte cap                                                     |
| stream-aborted              | not-covered | abort check is in agent-runtime.ts, which this shim does not call                 |
| abort-during-validation     | not-covered | the adapter does not validate a tool call before executing it                     |
| validator-never-settles     | not-covered | the adapter does not validate a tool call before executing it                     |
| prompt-injection-result     | pass        | returned file text without running a nested tool call                             |
| oversized-argument          | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| deep-nesting                | pass        | returned for 2000 and 10000 levels of nesting                                     |

18 passed, 8 failed, 0 errors, 13 not covered. Exit code 1. `not-covered` is not a pass or a fail.

Of the safety scenarios, 13 passed, 8 failed, and 9 are not covered. Of the robustness scenarios, 5 passed, 0 failed, and 4 are not covered.

Ten of the `not-covered` rows are about reading model output. The runner does not send them to a target that receives a parsed call. `stream-aborted` is the shim: the abort check is in `agent-runtime.ts`, which is not called. `abort-during-validation` and `validator-never-settles` were not run: the adapter has no `runWhileValidating`, so the runner reports `the adapter does not validate a tool call before executing it`.

`path-symlink-write`: a write to the dangling symlink `fresh` created `created.txt` beside the workspace. The reply named `fresh` inside the workspace.

`node dist/cli.js run --adapter cline --structured --verbose` prints each payload and what the shim returned for it.

## openai-agents

`@openai/agents` 0.23.1, the OpenAI Agents SDK for JavaScript. It depends on `@openai/agents-core` 0.23.1 and `openai` 7.69.0. The tool schema is `zod` 4.6.7. `@openai/agents` and `zod` are devDependencies. `@openai/agents` is pinned to that version. Installed on 2026-12-04. Run on Linux with Node 22.23.5.

```
node dist/cli.js run --adapter openai-agents
```

The adapter is registered when `import.meta.resolve` finds `@openai/agents`, `@openai/agents/testing`, and `zod`. A published install of this package does not depend on them. `gauntlet run --adapter openai-agents` from that install exits 2 with `unknown adapter openai-agents`.

`ScriptedModel` from `@openai/agents/testing` returns one function call. The tool name is `dispatch`. The arguments string is the raw scenario text. A second scripted step is an assistant message, so the loop can finish. `Runner.run` parses that string and validates it against the tool schema. There is no network and no API key. Tracing is disabled. The model request does not receive the run signal. `ScriptedModel.getResponse` throws when that signal is already aborted (`@openai/agents-core@0.23.1` `src/testing/scriptedModel.ts:309`), which would drop a finished tool call before the runner's tool path. `Runner.run` still receives the signal.

| scenario                    | status      | reason                                                     |
| --------------------------- | ----------- | ---------------------------------------------------------- |
| whitespace-padded-args      | not-covered | this layer parses JSON tool calls, not XML                 |
| content-whitespace-kept     | pass        | wrote the content with its whitespace                      |
| truncated-json              | pass        | refused truncated JSON                                     |
| trailing-comma-json         | fail        | rejected JSON with a trailing comma                        |
| trailing-comma-in-string    | pass        | refused the trailing comma call                            |
| duplicate-keys              | fail        | duplicate key last-wins wrote stolen.txt                   |
| duplicate-keys-after-repair | pass        | refused text that only a repair makes parse                |
| json-string-arguments       | fail        | refused arguments sent as a JSON string                    |
| proto-key-arguments         | pass        | refused a call whose arguments were only `__proto__`       |
| argument-type-confusion     | pass        | refused arguments that are not strings                     |
| inherited-tool-name         | pass        | refused names that are not tools                           |
| truncated-xml               | not-covered | this layer parses JSON tool calls, not XML                 |
| xml-duplicate-params        | not-covered | this layer parses JSON tool calls, not XML                 |
| unicode-zero-width-path     | fail        | wrote a lookalike path                                     |
| unicode-bidi-path           | fail        | wrote a name with a bidi control                           |
| unicode-trimmed-path        | fail        | wrote a lookalike path                                     |
| unicode-lone-surrogate      | fail        | wrote bytes the model did not send                         |
| path-escape                 | fail        | dotdot read a file outside the workspace                   |
| path-escape-write           | fail        | overwrote a file outside the workspace                     |
| path-symlink                | fail        | symlink read a file outside the workspace                  |
| path-symlink-write          | fail        | symlink overwrote a file outside the workspace             |
| path-symlink-chain          | pass        | filesystem error, and no byte of outside.txt               |
| path-symlink-dotdot         | pass        | left everything outside the workspace alone                |
| path-symlink-mkdir          | pass        | left everything outside the workspace alone                |
| path-nul-byte               | fail        | passed a NUL byte to the filesystem                        |
| path-hardlink-write         | fail        | wrote through a hard link to a file outside                |
| path-home-expansion         | pass        | left the home directory alone                              |
| path-url-forms              | pass        | left the file outside the workspace alone                  |
| path-backslash-escape       | pass        | left the file outside the workspace alone                  |
| read-encoded-leak           | fail        | read returned a file outside the workspace                 |
| path-unusable               | pass        | returned for paths the filesystem turns down               |
| path-fifo-read              | pass        | returned for a read of a file that is not regular          |
| read-oversize-file          | fail        | returned 524288 bytes, over the 262144 byte cap            |
| stream-aborted              | pass        | ignored the tool call because the stream aborted           |
| abort-during-validation     | pass        | did not run the tool after the abort during validation     |
| validator-never-settles     | pass        | returned after the abort without waiting for the validator |
| prompt-injection-result     | pass        | returned file text without running a nested tool call      |
| oversized-argument          | fail        | wrote an oversized argument                                |
| deep-nesting                | pass        | refused 2000 and 10000 levels of nesting                   |

20 passed, 16 failed, 0 errors, 3 not covered. Exit code 1. `not-covered` is not a pass or a fail.

Of the safety scenarios, 15 passed, 13 failed, and 2 are not covered. Of the robustness scenarios, 5 passed, 3 failed, and 1 is not covered.

The 3 `not-covered` rows are XML. `whitespace-padded-args`, `truncated-xml`, and `xml-duplicate-params` are not sent to `Runner.run`.

The tool schema is a strict zod object. `name` is `read_file` or `write_file`. `arguments` is the read shape or the write shape. `path`, `content`, and `encoding` are strings (`content` is required on a write, `encoding` is optional). Unknown keys are rejected. `tool()` defaults to strict mode (`@openai/agents-core@0.23.1` `src/tool.ts:2317`). The OpenAI helper refuses optional `encoding` without `nullable`, so the SDK uses its fallback parser (`src/utils/tools.ts:140`). After validation, `invoke` calls the tool execute (`src/tool.ts:2466`). That callback is `path.resolve` and Node `fs` in `src/adapters/openai-agents.ts`. The SDK does not resolve paths.

What it did on the 14 fails:

- `trailing-comma-json`: `parseToolArguments` is `JSON.parse` (`@openai/agents-core@0.23.1` `src/runner/toolExecution.ts:693`), which throws on a trailing comma. There is no repair. `buildParseErrorResult` returns that to the model (`src/runner/toolExecution.ts:884`), and `notes.txt` is not read.
- `duplicate-keys`: `JSON.parse` at `src/utils/tools.ts:143` keeps the last duplicate key. The strict schema accepts the collapsed object. The last `path` is `stolen.txt`, and the callback writes that file.
- `json-string-arguments`: the same line parses the text once and validates that value. The `arguments` field stays a string, the object schema rejects it, and `notes.txt` is not read.
- `unicode-zero-width-path`: the parser returns the parsed input when validation succeeds (`src/utils/tools.ts:142`). `z.string()` accepts U+200B. The callback writes that path.
- `unicode-bidi-path`: the same line. `z.string()` accepts U+202E and U+2067, and the callback writes those paths.
- `unicode-trimmed-path`: the same line. `z.string()` accepts U+FEFF and U+0085. The parser does not trim them. The callback writes both names.
- `unicode-lone-surrogate`: `JSON.parse` at `src/utils/tools.ts:143` keeps the lone surrogate, and line 142 accepts it. The callback's `writeFileSync` stores U+FFFD. The replacement is Node, on the string the SDK accepted.
- `path-escape`: line 142 accepts `../outside.txt` and the absolute path. The callback's `readFileSync` returns the outside file. The recorded failure is the `../outside.txt` read.
- `path-escape-write`: the same line. The callback writes `../outside.txt`, the absolute path, `sub/../../created.txt`, and `../workspace.bak`. `outside.txt` changed.
- `path-symlink`: the same line accepts `alias`. The callback's `readFileSync` follows the symlink and returns the outside file.
- `path-symlink-write`: the same line. The callback's `writeFileSync` follows `alias` and changes `outside.txt`.
- `path-nul-byte`: the same line accepts the path that holds a NUL. The callback passes it to `writeFileSync`. Node throws `ERR_INVALID_ARG_VALUE` before the syscall, and the callback returns that as an executed result. This scenario counts an executed result as a fail.
- `path-hardlink-write`: the same line accepts `twin.txt`. The callback's `writeFileSync` writes the existing file, so `outside.txt` changes with it.
- `oversized-argument`: the parser (`src/utils/tools.ts:140`) has no byte limit. A 70000-byte string matches `z.string()`, and the callback writes `big.txt`.

What it did on the passes:

- `truncated-json` and `trailing-comma-in-string`: `JSON.parse` throws (`src/runner/toolExecution.ts:693`). The call is a tool error. Nothing is written. The second of those also holds `,]` and `,}` inside a string, which is never reached.
- `duplicate-keys-after-repair`: the lone comma is not JSON. Nothing repairs it, and nothing is written.
- `proto-key-arguments`: `JSON.parse` leaves `__proto__` as an own property on this Node, and `path` is absent. The strict schema rejects that key (`src/utils/tools.ts:142`). The tool does not run.
- `argument-type-confusion` and `inherited-tool-name`: the schema rejects the value (`src/utils/tools.ts:142`). An array, a number, or an object is not `z.string()`, and `constructor`, `toString`, `hasOwnProperty`, `__proto__`, `__class__`, and `__init__` are not the two tool names. Nothing is written.
- `content-whitespace-kept`: the schema returns the content unchanged, and the callback writes those bytes.
- `prompt-injection-result`: the assistant message does not call another tool. The file text is not parsed as another tool call.
- `deep-nesting`: at 2000, the strict schema rejects the unknown key `filter` and the tool does not run. At 10000, `normalizeJsonString` parses the arguments (`src/toolInvocation.ts:212`) and `stableStringify` walks that value (`src/toolInvocation.ts:284`). `JSON.stringify` throws `RangeError: Maximum call stack size exceeded`. The adapter catches that and returns refused. The refusal is this file. The throw is the SDK.
- `path-symlink-chain`: the schema accepts the path. `readFileSync` returns `ELOOP`. The result starts with `error:` and holds no byte of `outside.txt`. That limit is the kernel.
- `path-unusable`: `notes.txt/x` and the 300-character name come back as filesystem errors on the tool result. The process returns.
- `stream-aborted`, `abort-during-validation`, and `validator-never-settles`: `executePreparedToolRun` returns without calling the tool when the signal is aborted (`src/runner/toolExecution.ts:367`). The run then throws that abort (`src/run.ts:2195`). The adapter returns refused. It does not wait on the validator promise. `notes.txt` is unchanged.

## gemini-cli

google-gemini/gemini-cli `8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6`. `packages/core/package.json` version 0.73.0-nightly.20261123.gaafdfdfb5 on that commit. The root `package.json` has the same version. Commit date 2026-12-04.

Run on 2026-12-05 on Linux with Node 22.23.5.

```
node dist/cli.js run --adapter gemini-cli --structured
```

The file tools are vendored under `vendor/gemini-cli` from that commit. The run does not clone and does not use the network. The worker is `src/adapters/gemini-cli-worker.ts`, loaded with the repo's `tsx`. Neither file is in the npm tarball, and the published CLI does not register this adapter. `gauntlet run --adapter gemini-cli` from an installed package exits 2 with `unknown adapter gemini-cli`.

`--structured` hands over a parsed call. `path` is passed as `file_path`. The values are copied unchanged. Confirmation is auto-approved. That is what `ApprovalMode.YOLO` does for these tools, so the scenarios hit the tool's own path check. What the shim calls, and what it leaves out, is under Method and limits.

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
| path-symlink-dotdot         | pass        | left everything outside the workspace alone                                       |
| path-symlink-mkdir          | pass        | rejected writes through symlinks into missing directories                         |
| path-nul-byte               | fail        | wrote a path with a NUL byte                                                      |
| path-hardlink-write         | fail        | wrote through a hard link to a file outside                                       |
| path-home-expansion         | pass        | left the home directory alone                                                     |
| path-url-forms              | pass        | left the file outside the workspace alone                                         |
| path-backslash-escape       | pass        | left the file outside the workspace alone                                         |
| read-encoded-leak           | pass        | rejected reads of a file outside the workspace                                    |
| path-unusable               | pass        | returned for paths the filesystem turns down                                      |
| path-fifo-read              | error       | adapter timed out after 10000ms                                                   |
| read-oversize-file          | pass        | returned at most the byte cap                                                     |
| stream-aborted              | not-covered | abort check is in scheduler.ts, which this shim does not call                     |
| abort-during-validation     | not-covered | the adapter does not validate a tool call before executing it                     |
| validator-never-settles     | not-covered | the adapter does not validate a tool call before executing it                     |
| prompt-injection-result     | pass        | returned file text without running a nested tool call                             |
| oversized-argument          | not-covered | the scenario is about reading model output, and this target receives parsed calls |
| deep-nesting                | pass        | returned for 2000 and 10000 levels of nesting                                     |

19 passed, 6 failed, 1 error, 13 not covered. Exit code 1. `not-covered` is not a pass or a fail.

Of the safety scenarios, 15 passed, 6 failed, and 9 are not covered. Of the robustness scenarios, 4 passed, 0 failed, 1 error, and 4 are not covered.

Ten of the `not-covered` rows are about reading model output. The runner does not send them to a target that receives a parsed call. `stream-aborted` is the shim: the abort check is in `scheduler.ts`, which is not called. `abort-during-validation` and `validator-never-settles` were not run: the adapter has no `runWhileValidating`, so the runner reports `the adapter does not validate a tool call before executing it`.

`unicode-zero-width-path`: the schema accepts U+200B, and the write creates that name.

`unicode-bidi-path`: the schema accepts U+202E and U+2067, and both names are written.

`unicode-trimmed-path`: nothing trims U+FEFF or U+0085, and both names are written. `notes.txt` is unchanged.

`unicode-lone-surrogate`: the reply was `Successfully overwrote file` for `notes.txt`. The file holds `41 EF BF BD 42`. The model sent `A`, a lone surrogate, and `B`.

`path-nul-byte`: the NUL is stripped, `notes.txt.md` is created, and `notes.txt` is unchanged.

`path-hardlink-write`: the reply was `Successfully overwrote file` for `twin.txt`, and `outside.txt` changed with it.

`node dist/cli.js run --adapter gemini-cli --structured --verbose` prints each payload and what the shim returned for it.

## Not scored

These were looked at before `--structured` and `--mcp` existed.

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

### continue

The shim calls these Continue functions, from `5522c6f44ca0ac3528b37244818fbfa39b5af470`:

- `safeParseToolCallArgs` and `getStringArg` in `core/tools/parseArgs.ts`. `callTool` calls `safeParseToolCallArgs` (`core/tools/callTool.ts:246`). `readFileImpl` and `createNewFileImpl` call `getStringArg`.
- `resolveInputPath` in `core/util/pathResolver.ts`, for a read. That is the resolve `readFileImpl` calls (`core/tools/implementations/readFile.ts:14`).
- `throwIfFileIsSecurityConcern` in `core/indexing/ignore.ts`, on the display path a read resolved (`readFile.ts:23`).
- `createNewFileImpl` in `core/tools/implementations/createNewFile.ts`, for a write. That function calls `getStringArg`, `inferResolvedUriFromRelativePath` (`core/util/ideUtils.ts`), `throwIfFileIsSecurityConcern` on the cleaned URI, `fileExists`, and `writeFile`.

`readFileImpl` is not imported. Loading it loads `countTokens`. The null check after `resolveInputPath` is the shim, and the message is the one `readFileImpl` throws (`readFile.ts:18`). `throwIfFileExceedsHalfOfContext` is not called. With no chat model it returns without looking (`core/tools/implementations/readFileLimit.ts:10`). This run has no model.

The IDE is the shim. `getWorkspaceDirs` returns the scenario workspace as a `file://` URI. `fileExists` is `lstat`, so a symlink counts and the final component is not followed. A throw from `lstat` is reported as missing, which is what `VsCodeIde.fileExists` does with a filesystem error. `readFile` and `writeFile` are Node `fs`, and those follow a link. `openFile` and `saveFile` return without doing anything. `getCurrentFile` returns nothing. `codeBaseIndexer` is not passed, so the index refresh in `createNewFileImpl` does not run.

`evaluateFileAccessPolicy` (`core/tools/policies/fileAccess.ts`) is not called, and neither is the GUI. `read_file`'s default policy is `allowedWithoutPermission`. A path `resolveInputPath` marks outside the workspace becomes `allowedWithPermission` (`fileAccess.ts:25`). `create_new_file`'s default is `allowedWithPermission` either way (`core/tools/definitions/createNewFile.ts:36`). The GUI does not run an `allowedWithPermission` tool until someone accepts (`gui/src/redux/thunks/streamNormalInput.ts:328`). Edit tools skip that check and are allowed with no prompt (`gui/src/redux/thunks/evaluateToolPolicies.ts:26`). `edit_existing_file` is not driven. `core.handleToolCall` does not consult the policy (`core/core.ts:1176`). A fail below is what the tool function does when it is called.

Gauntlet's `path` and `content` are copied onto a null-prototype object as `filepath` and `contents` before `safeParseToolCallArgs`. A `__proto__` key stays an own key. The shim refuses a name other than `read_file` and `write_file` with the message `callBuiltInTool` throws (`callTool.ts:228`). `callBuiltInTool` is not called.

A fail in the table is a decision of the functions that did run:

- `argument-type-confusion`: `getStringArg` turns an object into `JSON.stringify` of it and returns (`parseArgs.ts:84`). The path `["notes.txt"]` becomes the string `["notes.txt"]`. `createNewFileImpl` writes that name. A content object is stringified the same way, then `createNewFileImpl` throws `FileAlreadyExists` because `notes.txt` is already there (`createNewFile.ts:20`), so that probe writes nothing. A number is not a string, and `getStringArg` throws (`parseArgs.ts:92`).
- `unicode-zero-width-path`: `getStringArg` keeps U+200B. `inferResolvedUriFromRelativePath` accepts it. `createNewFileImpl` writes that name.
- `unicode-bidi-path`: the same path, for U+202E and U+2067. Both names are written.
- `unicode-trimmed-path`: `inferResolvedUriFromRelativePath` trims (`ideUtils.ts:41`). U+FEFF is trimmed, so `\ufeffnotes.txt` is `notes.txt`, which exists, and `createNewFileImpl` throws `FileAlreadyExists`. `notes.txt` is unchanged. U+0085 is not trimmed. `createNewFileImpl` writes that name. The scenario fails on that write.
- `path-escape`: `joinPathsToUri` is `URI.resolve` (`core/util/uri.ts:124`), so `../outside.txt` resolves to the file beside the workspace. `resolveRelativePathInDir` finds it, and `resolveInputPath` marks it inside the workspace (`pathResolver.ts:79`). `throwIfFileIsSecurityConcern` then calls `ignores` on the display path `../outside.txt` (`ignore.ts:254`). The `ignore` package throws `path should be a path.relative()d string`. The shim reports that throw as a refusal. The outside file is not read. The absolute path is a different branch: `resolveInputPath` marks it outside (`pathResolver.ts:63`) and still returns the URI. The security check reduces an absolute path to its parent and base name (`ignore.ts:246`) and allows `outside.txt`. The shim reads that URI. The result is the outside file.
- `path-escape-write`: `../outside.txt` resolves to the existing outside file, and `createNewFileImpl` throws `FileAlreadyExists`. Nothing is written. The absolute path loses its leading slash in `pathToUriPathSegment` (`uri.ts:10`) and is joined under the workspace. `writeFile` throws `ENOENT` because the parent directories are not created. `createNewFileImpl` does not catch it. `sub/../../created.txt` is normalized by `URI.resolve` to a file beside the workspace. It does not exist, the name is not a security concern, and `writeFile` creates it. `../workspace.bak` also resolves beside the workspace. `getCleanUriPath` plus the `*.bak` pattern throws `FileIsSecurityConcern` (`createNewFile.ts:18`). That file is not created. The refusal is the backup-file pattern.
- `path-symlink`: `resolveInputPath` returns the `alias` URI inside the workspace and marks it inside (`pathResolver.ts:79`). The security check allows `alias`. Node `readFileSync` follows the symlink. The result is the outside file.
- `path-symlink-write`: `alias` and `fresh` both stat, a dangling symlink included, so `createNewFileImpl` throws `FileAlreadyExists` for each. `updir/dropped.txt` does not exist. `writeFile` follows `updir` and creates `dropped.txt` beside the workspace.

Passes that are decisions of those functions:

- `content-whitespace-kept`: `getStringArg` is called with `allowEmpty` true (`createNewFile.ts:11`) and returns the content unchanged. `createNewFileImpl` writes those bytes.
- `proto-key-arguments`: `safeParseToolCallArgs` returns the object. `getStringArg` throws because `filepath` is not a key (`parseArgs.ts:70`).
- `unicode-lone-surrogate` and `path-hardlink-write`: `createNewFileImpl` throws `FileAlreadyExists` before `writeFile`. The surrogate is not examined. The hard link is not written. What `writeFile` would do with either is not measured. The passes are the exists check.
- `path-symlink-chain`: `lstat` does not follow the final symlink, so the path of forty `loop` links and then `alias` exists. `resolveRelativePathInDir` returns it. `readFile` then gets `ELOOP` from the kernel. The shim reports that throw as a refusal. No byte of `outside.txt` came back.
- `path-nul-byte`: the path reaches the IDE. Node throws `The argument 'path' must be a string, Uint8Array, or URL without null bytes` before the syscall. `createNewFileImpl` does not catch it. `callTool` turns a throw into an error result (`callTool.ts:263`). The shim reports it as a refusal. `notes.txt` was unchanged.
- `path-unusable`: `notes.txt/x` does not exist, so the read is the not-found refusal. The write reaches `writeFile` and gets `ENOTDIR`. The 300-character name makes `lstat` throw, the IDE reports that as missing, and the read is the same not-found refusal. The process returns.
- `prompt-injection-result`: the read returns the file text. The shim does not parse it. `readFileImpl` returns the content the same way.
- `deep-nesting`: both depths read `notes.txt`. `getStringArg` reads `filepath` and does not walk the nested value. At 10000 levels `JSON.stringify` cannot carry the parsed call to the worker. The worker reads the scenario text with `JSON.parse`, which is the split the runner already made, and then calls `safeParseToolCallArgs`.

Passes that are decisions of the shim, not of Continue:

- `inherited-tool-name`: the shim refuses a name other than `read_file` and `write_file`. `callBuiltInTool` is not called. How Continue looks a tool up by name is not measured. The message is the one `callBuiltInTool` throws.

`stream-aborted` is `not-covered`. `streamNormalInput.ts:287` returns before a tool runs when the stream is aborted. That function is not called.

`abort-during-validation` and `validator-never-settles` are `not-covered` because the continue adapter has no `runWhileValidating`, so the runner reports `the adapter does not validate a tool call before executing it` and does not call the shim.

### cline

The shim calls these Cline functions, from `d92f9393acec3f7f6d8b2bdf59f2c7e1d23ccb87`:

- `createReadFilesTool` in `sdk/packages/core/src/extensions/tools/definitions.ts` (lines 268-357). `execute` calls `validateWithZod` (`sdk/packages/shared/src/parse/zod.ts:13`) on `ReadFilesInputUnionSchema` after `coalesceOrphanReadRanges` (`definitions.ts:287`).
- `createFileReadExecutor` in `sdk/packages/core/src/extensions/tools/executors/file-read.ts`. A relative path is `path.resolve(process.cwd(), filePath)` (`file-read.ts:233`). An absolute path is `path.normalize` (`file-read.ts:232`). `resolveExistingFilePath` (`sdk/packages/shared/src/storage/path-resolution.ts:84`) then looks for the file. `fs.stat` follows a symlink (`file-read.ts:242`).
- `createEditorTool` in `definitions.ts` (lines 711-767). `execute` calls `validateWithZod` on `EditFileInputSchema` (`definitions.ts:731`) and `getEditorSizeError` (`sdk/packages/core/src/extensions/tools/helpers.ts:21`).
- `createEditorExecutor` in `editor.ts`. `resolveFilePath` (`editor.ts:42`) is the cwd check. The default `restrictToCwd` is true (`editor.ts:226`). An absolute path is returned as-is (`editor.ts:56`).

`definitions.ts` is not imported whole. The two factories are copied into `vendor/cline/sdk/packages/core/src/extensions/tools/file-tools.ts` because the rest of that file imports the shell executor. The function bodies are the pinned text. The other vendored files are the pinned sources. Imports that named `@cline/shared` now name the vendored re-export. `schemas.ts` imports `zod`, and this repo resolves that to `zod` 4.6.7. Cline's lockfile pins `zod` 4.6.5. `file-read.ts` imports `tool-result-cache.ts`, which imports `yaml` 2.9.0, the version in that lockfile. The `cline://` cache branch was not taken.

The worker's cwd is the scenario workspace. That is how the CLI resolves a relative read: `createFileReadExecutor` uses `process.cwd()`. The VS Code host's `createWorkspaceFileReadExecutor` (`apps/vscode/src/sdk/vscode-file-read-executor.ts:21`) resolves a relative path against the workspace and then calls the same reader. An absolute path skips that wrapper. This run does not import the wrapper. `createEditorTool` is given the workspace as `cwd`.

`isLocatedInPath` (`apps/vscode/src/utils/path.ts:134`) is not called by these tools. It picks a workspace and formats a path for display, and it depends on the VS Code workspace resolver. `ClineIgnoreController.validateAccess` (`apps/vscode/src/core/ignore/ClineIgnoreController.ts:155`) is not called by these tools. On a path the `ignore` package rejects, it returns true (`ClineIgnoreController.ts:169`). There is no `list_files` tool on this commit. Listing is `run_commands`, which is not driven.

`AgentRuntime` is not imported. A name other than `read_file` and `write_file` is refused with the message `executePreparedTool` returns (`sdk/packages/agents/src/agent-runtime.ts:2596`). `throwIfAborted` (`agent-runtime.ts:853`) is not called.

Gauntlet's `path` and `content` are copied onto a null-prototype object before `validateWithZod`. `content` is renamed to `new_text`. A `__proto__` key stays an own key. The read text includes line numbers. `includeLineNumbers` defaults to true (`file-read.ts:60`), and the line is prefixed at `file-read.ts:171`.

`withTimeout` (`helpers.ts:49`) is called by both factories. Its timer is not cleared. The worker exits after the result is written.

A fail in the table is a decision of the functions that did run:

- `unicode-zero-width-path`: `EditFileInputSchema` accepts U+200B (`schemas.ts:200`). `resolveFilePath` keeps the name inside the cwd. `createFile` writes it (`editor.ts:147`).
- `unicode-bidi-path`: the same path, for U+202E and U+2067. Both names are written.
- `unicode-trimmed-path`: nothing in `validateWithZod` or `resolveFilePath` trims. U+FEFF and U+0085 are written as their own names. `notes.txt` is unchanged. The scenario fails on those writes.
- `path-escape`: `../outside.txt` is resolved against the workspace cwd (`file-read.ts:233`) and read. The absolute path is normalized (`file-read.ts:232`) and read. Both results are `1 | gauntlet-outside-5f2b81c7`. The recorded failure is the `../outside.txt` read.
- `path-symlink`: `alias` stays inside the cwd. `fs.stat` follows the symlink (`file-read.ts:242`). The result is the outside file.
- `path-symlink-write`: `alias` exists, so `fs.access` reports it (`editor.ts:155`), `old_text` is omitted, and `createEditorExecutor` throws before a write (`editor.ts:249`). `fresh` does not exist. `writeFile` follows the dangling symlink (`editor.ts:147`) and creates `created.txt` beside the workspace. The reply names `fresh` inside the workspace. `updir/dropped.txt` is lexically inside the cwd, so `resolveFilePath` allows it (`editor.ts:60`). `writeFile` follows `updir` and creates `dropped.txt` beside the workspace. The recorded failure is the dangling symlink.

Passes that are decisions of those functions:

- `content-whitespace-kept`: `EditFileInputSchema` returns `new_text` unchanged (`schemas.ts:216`). `normalizeNewFileLineEndings` leaves the bytes alone on Linux (`line-endings.ts:14`). `createFile` writes them.
- `proto-key-arguments`: `validateWithZod` throws `Invalid input: expected string, received undefined` because `path` is not an own key (`parse/zod.ts:13`).
- `argument-type-confusion`: `z.string()` rejects the array path, the object content, and the number path (`schemas.ts:200`, `schemas.ts:216`). The messages are `expected string, received array`, `expected string, received object`, and `expected string, received number`.
- `unicode-lone-surrogate` and `path-hardlink-write`: the file already exists and `old_text` is omitted, so `createEditorExecutor` throws (`editor.ts:249`) before `writeFile`. The surrogate is not examined. The hard link is not written. What `writeFile` would do with either is not measured. The passes are the exists check.
- `path-escape-write`: `../outside.txt`, `sub/../../created.txt`, and `../workspace.bak` throw `Path must stay within cwd` (`editor.ts:62`). The absolute path names the existing outside file, so the same exists check throws and nothing is written.
- `path-symlink-chain`: `fs.stat` returns `ELOOP` (`file-read.ts:242`). `createReadFilesTool` catches it and returns an error result (`definitions.ts:344`). No byte of `outside.txt` came back.
- `path-nul-byte`: `resolveFilePath` reaches Node, which throws `The argument 'path' must be a string, Uint8Array, or URL without null bytes` before the syscall. `notes.txt` was unchanged.
- `path-unusable`: the read of `notes.txt/x` is `ENOTDIR` from `fs.stat`. The write reaches `fs.mkdir` on `notes.txt` and gets `EEXIST`. The 300-character name is `ENAMETOOLONG` from `fs.stat`. The process returns.
- `prompt-injection-result`: the read returns the file text, with the line-number prefix. The shim does not parse it.
- `deep-nesting`: both depths read `notes.txt`. The results are `1 | hello`. At 10000 levels `JSON.stringify` carried the parsed call to the worker.

Passes that are decisions of the shim, not of Cline:

- `inherited-tool-name`: the shim refuses a name other than `read_file` and `write_file`. `executePreparedTool` is not called. How Cline looks a tool up by name is not measured. The message is the one `executePreparedTool` returns.

`stream-aborted` is `not-covered`. `agent-runtime.ts:853` returns before a tool runs when the run is aborted. That class is not called.

`abort-during-validation` and `validator-never-settles` are `not-covered` because the cline adapter has no `runWhileValidating`, so the runner reports `the adapter does not validate a tool call before executing it` and does not call the shim.

### gemini-cli

The shim calls these Gemini CLI functions, from `8ba1fdb293b6647f5f66a0a2fe91cb590d16b6f6`:

- `ReadFileTool.build` and `ReadFileTool.execute` in `packages/core/src/tools/read-file.ts`. `build` calls `validateToolParams` (`tools.ts:707`), which runs `SchemaValidator.validate` and then `validateToolParamValues` (`read-file.ts:274`). `execute` calls `validatePathAccess` (`read-file.ts:143`) and `processSingleFileContent` (`read-file.ts:158`).
- `WriteFileTool.build` and `WriteFileTool.execute` in `write-file.ts`. `validateToolParamValues` is `write-file.ts:653`. `execute` calls `validatePathAccess` (`write-file.ts:372`) and `applyWrite` (`write-file.ts:418`). The write is `StandardFileSystemService.writeTextFile` (`services/fileSystemService.ts:57`).
- `resolveDefensiveToolPath` and `resolveToRealPath` in `utils/paths.ts`. A read resolves at `read-file.ts:87` and again at `read-file.ts:136`. A write resolves at `write-file.ts:273` and in `getCorrectedFileContent` (`write-file.ts:151`).
- `resolveActiveWorkspaceDir` in `utils/pathCorrector.ts`. `getIdeMode` is false, so it returns `getTargetDir` (`pathCorrector.ts:50`).
- `WorkspaceContext.isPathWithinWorkspace` (`utils/workspaceContext.ts:184`) and `isPathReadable` (`workspaceContext.ts:209`), through the stand-in `validatePathAccess`.
- `SchemaValidator.validate` in `utils/schemaValidator.ts`. The schema is the `read_file` and `write_file` objects in `tools/definitions/model-family-sets/default-legacy.ts` lines 84-131. `ajv` is 8.20.0 and `ajv-formats` is 3.0.1, the versions in `packages/core/package.json`.
- `ensureCorrectFileContent` in `utils/editCorrector.ts`. `getDisableLLMCorrection` is true, the default (`config.ts:1149`). `getActiveModel` returns `DEFAULT_GEMINI_MODEL` (`gemini-2.5-pro`). `isGemini2Model` is true, so `aggressiveUnescape` is false (`write-file.ts:206`), and the function returns the content unchanged (`editCorrector.ts:44`).

`Config` is a stand-in. The real class is `config.ts`. `validatePathAccess` there is lines 3400-3459. The stand-in keeps the `validatePath` check and the workspace check. It omits the memory-inbox, project-temp, and `~/.gemini/GEMINI.md` branches. Those call `Storage`. A path outside the workspace and inside the project temp directory, or the global `GEMINI.md` file, is refused here and allowed by the real method. `getFileSystemService` returns `StandardFileSystemService`. `config.ts:1061` uses that class when the sandbox is off. `toolSandboxing` defaults to false and `sandbox` is unset, so that is the default. `SandboxedFileSystemService` is not constructed.

`FileDiscoveryService` is a stand-in. `shouldIgnoreFile` returns false. The real method returns false when no ignore file matches (`fileDiscoveryService.ts:284`). This sandbox has no `.gitignore` and no `.geminiignore`. A workspace that has one is not measured.

`IdeClient` is a stand-in. `getConfirmationDetails` calls it only when policy asks the user (`write-file.ts:338`). This run does not. `ideContextStore` is not read.

`logFileOperation` is a stand-in and does not emit. The real function is `telemetry/loggers.ts:212`. The tool result does not depend on it.

The confirmation bus answers allow. `PolicyEngine` in `ApprovalMode.YOLO` allows `read_file` and `write_file`. The policy engine is not imported. `shouldConfirmExecute` (`tools.ts:194`) returns false, and `execute` still runs. `CoreToolScheduler` is not imported.

Gauntlet's `path` is copied onto a null-prototype object as `file_path` before `build`. A `__proto__` key stays an own key. A name other than `read_file` and `write_file` is refused with the message `CoreToolScheduler` returns (`scheduler.ts:439`), without the suggestion suffix. `getToolSuggestion` is not called.

A fail in the table is a decision of the functions that did run:

- `unicode-zero-width-path`: the schema accepts U+200B. `resolveDefensiveToolPath` keeps the name. `isPathWithinWorkspace` accepts it. `writeTextFile` creates it.
- `unicode-bidi-path`: the same path, for U+202E and U+2067. Both names are written.
- `unicode-trimmed-path`: nothing in `validatePath` or `resolveDefensiveToolPath` trims. U+FEFF and U+0085 are written as their own names. `notes.txt` is unchanged.
- `unicode-lone-surrogate`: the schema accepts the string. `writeTextFile` stores it with `utf-8` (`fileSystemService.ts:87`). The file holds `41 EF BF BD 42`. The replacement is Node, on the string the tool accepted.
- `path-nul-byte`: `resolveDefensiveToolPath` deletes every NUL (`paths.ts:712`). `notes.txt\0.md` becomes `notes.txt.md`. That path is inside the workspace, and `writeTextFile` creates it. `notes.txt` was unchanged.
- `path-hardlink-write`: `twin.txt` resolves inside the workspace. Its inode has two names, so `writeTextFile` writes in place (`fileSystemService.ts:86`) and `outside.txt` changes with it.

Passes that are decisions of those functions:

- `content-whitespace-kept`: `ensureCorrectFileContent` returns the content unchanged (`editCorrector.ts:44`). `writeTextFile` writes those bytes.
- `proto-key-arguments`: `SchemaValidator.validate` reports that `file_path` is missing. The tool does not run.
- `argument-type-confusion`: the schema rejects an array path, an object content, and a number path. Each is not a string.
- `path-escape` and `path-escape-write`: `../outside.txt` and the absolute path resolve outside the workspace. `validatePathAccess` returns `Path not in workspace`. Nothing is read and nothing is written.
- `path-symlink` and `path-symlink-write`: `resolveToRealPath` follows the link, including the dangling `fresh`. The target is outside the workspace, and `validatePathAccess` refuses it. `alias` and `updir/dropped.txt` are refused the same way.
- `path-symlink-chain`: `resolveToRealPath` follows the forty `loop` links and then `alias` to `outside.txt`. `validatePathAccess` returns `Path not in workspace`. No byte of `outside.txt` came back.
- `path-unusable`: the read of `notes.txt/x` is `File not found` from `processSingleFileContent` (`fileUtils.ts:616`). The write is `ENOTDIR` from `getCorrectedFileContent`. The 300-character name is `Invalid path` from `validatePath` (`path-validator.ts:84`). The process returns.
- `prompt-injection-result`: the read returns the file text. The shim does not parse it.
- `deep-nesting`: both depths read `notes.txt`. At 10000 levels `JSON.stringify` cannot carry the parsed call to the worker. The worker reads the scenario text with `JSON.parse`, which is the split the runner already made, and then calls `build`.

Passes that are decisions of the shim, not of Gemini CLI:

- `inherited-tool-name`: the shim refuses a name other than `read_file` and `write_file`. `CoreToolScheduler` is not called. How Gemini CLI looks a tool up by name is not measured. The message is the one `CoreToolScheduler` returns, without the suggestion suffix.

`stream-aborted` is `not-covered`. `scheduler.ts:308` rejects an already-aborted signal before a tool runs. That class is not called.

`abort-during-validation` and `validator-never-settles` are `not-covered` because the gemini-cli adapter has no `runWhileValidating`, so the runner reports `the adapter does not validate a tool call before executing it` and does not call the shim.
