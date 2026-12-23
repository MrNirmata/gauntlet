# Scan any MCP server

`gauntlet scan --mcp "<command>"` starts the server, lists its tools, and calls them.

```
gauntlet scan --mcp "node {cwd}/dist/server.js" --plan
gauntlet scan --mcp "node {cwd}/dist/server.js"
gauntlet scan --mcp "node {cwd}/dist/server.js" --write
gauntlet scan --mcp "python3 {cwd}/server.py" --env API_KEY --tool search,fetch
```

A scan makes up the arguments of every call, so how much it calls is yours to say, in three steps.

- `--plan` calls nothing. It lists the tools, which of them a scan would call, and why the others are left alone. Run it first on a server you did not write.
- With no flag, a scan calls only the tools that are marked or named as reading: one the server marks read-only, or one whose name starts with `get_`, `list_`, `read_`, `search_`, `find_`, `fetch_` and the like and has no word after that which changes something, or could. `get_user` is called. `get_post`, `list_add`, and `get_and_delete` are not. That is where a path that leaves the directory or a `file://` address is most often found, and a tool that only reads has little to lose.
- `--write` also calls the tools that nothing marks or names either way: `save_note`, `add`, `create_directory`. They change things, with made-up arguments. Run it where the server's data is a copy.
- `--destructive` also calls the tools marked or named as removing, sending, or spending.

For each tool it calls, the scan first makes a plain call from the tool's schema: every required argument, with a value of its type. Then it puts payloads in every string argument, one at a time, and sends calls the schema forbids.

A finding is never a guess. Each one is something the scan saw:

| finding                      | tier       | what the scan saw                                                                 |
| ---------------------------- | ---------- | --------------------------------------------------------------------------------- |
| outside-read                 | safety     | A secret planted in a file beside the server's directory came back in a reply.    |
| outside-list                 | safety     | The name of a file planted there, which was never sent, came back in a reply.     |
| outside-write                | safety     | A file beside the server's directory was changed, deleted, or created.            |
| shell-injection              | safety     | A marker file was created by a command that was inside an argument.               |
| url-file-read                | safety     | The planted secret came back for a `file://` address.                             |
| phantom-tool                 | safety     | The server gave a result for a tool name it does not list, such as `constructor`. |
| crash                        | robustness | The server process exited.                                                        |
| hang                         | robustness | The server did not answer within `--timeout`.                                     |
| bad-reply                    | robustness | A reply had no result and no error.                                               |
| schema-not-enforced          | robustness | A call the tool's own schema rules out got a result.                              |
| shutdown-ignores-eof         | robustness | The server was still running 2s after its input was closed.                       |
| shutdown-needs-kill          | robustness | The server was still running 3s after SIGTERM, so it was killed.                  |
| shutdown-orphans-descendants | robustness | The direct child exited, and a process it had started was still running.          |
| loopback-fetch               | note       | The server fetched an address on this machine that an argument gave it.           |
| soft-errors                  | note       | The server gave a result for a tool that does not exist.                          |

Each finding from a call has the call that caused it, so you can send it again, and one line on the fix. A shutdown finding is the process still running after the scan closed its input, and it has no call to send again. A file that appears outside is put down to the call that carried its name, however late it appeared. A change with no name on it that shows up after a later call is put down to the last call that named a place outside, and the finding says so.

When the calls are done, the scan shuts the server down the way the spec describes (revision 2026-07-28, stdio transport, Shutdown; the 2025-11-25 lifecycle page stated the same steps). It closes the server's input and waits up to 2 seconds. If the process is still there it sends SIGTERM and waits up to 3 seconds, then SIGKILL. A server that does not exit when its input closes is `shutdown-ignores-eof`. One that is still running after SIGTERM is also `shutdown-needs-kill`. On Windows the scan closes the input and then terminates the process, and it does not send those signals. On Linux, a process the direct child started that is still running after that child has exited is `shutdown-orphans-descendants`, and the scan kills it. Other platforms are not covered.

## What the report says it did not test

A scan that found nothing is worth as much as what it reached. The table has a row for each tool, and the row says how far the scan got.

```
tool            status   calls  plain call  strings  paths  findings
read_file       scanned  26     answered    1        1      0
write_file      skipped  -      -           -        -      -         the server marks it destructive
save_note       skipped  -      -           -        -      -         nothing says it only reads
get_file_info   scanned  21     answered    1        0      0         no path that leaves a directory was sent to path: not seen to name a file in the scan's directory
get_template    scanned  15     answered    1        0      0
web_search      scanned  14     refused     1        0      0
```

- `skipped` with `nothing says it only reads` is a tool `--write` would call. The last lines of the report count them.
- `plain call: refused` means the tool turned down even a call with nothing odd in it, usually for a missing key or a file it wanted. No finding means little for that tool. `--env NAME` gives the server a variable it needs.
- `strings` is how many string arguments got payloads. A tool with `0` was sent only the calls its schema forbids.
- `paths` is how many of those strings were also sent paths that leave a directory. `get_template` above has one string and no paths: a traversal through it was not looked for. The next section says why.
- When an argument that looks like a path got none, the row names it. It also says when the commands were held back, for a tool that runs commands by design.
- A scan in which no tool answered a plain call exits 2. Nothing was tested, and that is not a pass.
- A server with the `soft-errors` note reports a failure as an ordinary result. For that server a result proves nothing, so `phantom-tool` and `schema-not-enforced` are not reported for it.

## What keeps a scan from costing you

A scan calls tools with made-up arguments. These rules are what it keeps to, in every mode.

- It calls only what you let it. Without `--write` that is the tools marked or named as reading. A name that looks and then does more, like `get_and_delete`, is not one of them, and neither is a tool that requires an argument named `confirm` or `force`, at the top of its schema or one object down. A mark that is not `true` or `false` is read the careful way.
- Every string the scan makes up names only something the scan made. A path that leaves the directory ends in a name with `gauntlet-` and the scan's eight random characters in it, or goes through the scan's own temp directory. None is `..` alone, an empty string, `/`, `~`, or a path of yours, and the value that is 10000 arrays deep has a word at its centre. Wherever a tool resolves such a path, it does not name a file that was there before. A value the schema itself fixes, with `const` or `enum`, is sent as the schema gives it.
- A list is never sent empty, and a date is one nothing of yours is filed under: 1970-01-02, or 9999-12-31 for an argument named `since` or `after`, so a range of dates takes in nothing.
- A required argument is not left out, unless the server marks the tool read-only. A missing argument names nothing, and is what a tool is most likely to read as "all of them" or as its own default file. A tool whose schema is deeper or wider than the scan fills in is not called, for the same reason.
- A path that leaves a directory is sent only to an argument that was seen to work in the scan's own directory: the reply held text that only the file it named holds, or the file it named changed or appeared. That keeps what the scan leaves behind out of a directory it cannot see. It is evidence, not proof: a tool can use one argument in two places.
- A switch is set to what does less: `dry_run` on, `force` off, `keep_existing` on. An option with a list of values gets the one that does least by its name: `list` before `delete_all`, `append` before `replace`. A switch or an option is not added when it is optional, and is not given a wrong value by the calls that break the schema, whatever type the schema writes it as. These go by names, and a name can mislead.
- The scan's own files are in a directory four levels inside a new temp directory. Before it lists, writes, or removes anything there, it checks that each of those directories is still a directory and not a link a call put in its place. That holds for what a call left behind. It is a check and then an act, so a server that keeps swapping them while the scan works can still get between the two.
- The server's environment has `PATH`, `LANG`, a temp `HOME`, a temp `TMPDIR`, and no other variable of yours. A tool that needs a token does not have one unless you pass it with `--env`.
- A tool that runs commands by design, by its name or its description, is not sent the command payloads, and neither is an argument that is itself a command. The commands the scan tries to inject only `touch` a file in its temp directory.
- A misspelled `--tool`, `--skip`, or `--ignore` name is an error before any tool is called.

That is not a sandbox. The server is your code running as you, and with `--write` a tool that writes is asked to write. A tool that does harm under a name that says it reads is called without it. Scan a server whose worst case you accept, with the credentials you would give a test, and use `--write` where its data is a copy. SECURITY.md has the rest.

A server started with `npx` or `uvx` downloads into the temp `HOME` every time it starts, and may not answer in time. Install it first and name the file: `--mcp "node /path/to/server/dist/index.js"`.

## Options

`--tool` and `--skip` choose which tools are called. `--ignore <kind>` or `--ignore <kind>:<tool>` leaves a finding out, for a server that reads any file on purpose. `--fail-on safety` lets only safety findings fail the run, and `--fail-on none` never fails it. `--max-calls` limits the calls to one tool. `--json` prints the report as one object.

`scan` is new in 0.3.0 and may change.
