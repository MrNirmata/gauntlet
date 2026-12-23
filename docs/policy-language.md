# The policy language

A policy decides whether a tool call may run. The gateway asks it about every call and gets back allow, deny, or ask, with a reason and with what an allowed call must also satisfy. The code is in `src/policy`, the contract in `src/policy/types.ts`, and policies to start from are in `examples/policies`.

```policy
policy "workspace"

let roots = ["/srv/work"]

rule reads-inside {
  when effect == "read" and args.path within roots
  allow
}

rule prod-writes {
  when effect == "write" and labels.env == "prod"
  ask "writes to prod need a person"
  limit 20 per 1m by session
}

rule no-secrets-out {
  when tainted and tool matches "http_*"
  deny "the session has read untrusted text"
}

default deny
```

## How a decision is made

Every rule is asked about every call. The order of the rules changes only which of several equal rules is named as the one that decided.

A condition has three outcomes: it holds, it does not hold, or it is undecided. It is undecided when the call lacks something the condition needs, has it in the wrong type, or has a text with more than one reading. The next section says exactly when.

The decision is the first of these that applies:

1. A deny rule holds or is undecided: deny.
2. An ask rule holds: ask.
3. An allow rule holds, or no rule holds and the default is allow: allow. If an ask rule is undecided, this becomes ask.
4. Otherwise the default. Without a `default` line it is deny.

So deny wins over ask, and ask wins over allow. A rule that holds is named before one that is undecided, and an earlier rule before a later one.

An undecided rule can make a decision stricter and never looser. The decision is at least as strict as it would be if the undecided condition held, and as it would be if the condition did not hold. Two results follow that are easy to miss. An undecided allow rule does not allow. An undecided ask rule does not turn a default deny into an ask, because nobody could then say what the person is being asked to approve.

`matched` in the decision lists the rules that held. Undecided rules are not in it. The reason says when the deciding rule was undecided, and why.

## Undecided

These are undecided:

- A field that is not there. A field inside `null` is not there either: `args.a.b` when `a` is `null`.
- A value of the wrong type: `args.n > 5` when `n` is `"10"`, or `args.path within "/a"` when `path` is a list.
- `==`, `!=`, and `in` between values of two types. `args.env != "prod"` is undecided when `env` is `["prod"]`, and is not true. `x == null` is the exception: it is true or false for any value that is there.
- A path, URL, or command that the helpers below do not accept.
- Arithmetic whose result is not a finite number.

`and`, `or`, and `not` pass it on, unless the other side settles the matter:

| a         | b         | a and b   | a or b    |
| --------- | --------- | --------- | --------- |
| true      | undecided | undecided | true      |
| false     | undecided | false     | undecided |
| undecided | undecided | undecided | undecided |

`not` of undecided is undecided. The order of the two sides does not matter. `any` and `in` work like a chain of `or`, `all` like a chain of `and`, and two lists are equal when `and` over their items says so.

Two forms turn a missing field into an answer. `has(args.x)` is true when the field is there, also when it is `null`, and false when it is missing. `args.x ?? 10` is 10 when the field is missing. Neither hides a wrong type: `has(args.a.b)` is undecided when `a` is a string, and `??` keeps a value that is there, `null` included.

This matters most in a deny rule. The rule below denies every call to every tool that has no `path`, because an undecided deny denies:

```policy
rule no-env-files {
  when args.path matches "**/.env"
  deny
}
```

`gauntlet policy check` warns about it. Start the condition with `has(args.path) and`, or name the tool.

## Values

| Type        | Written                                             | Notes                                                                                                                                   |
| ----------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| string      | `"a\n"`, `'^\d+$'`                                  | Between double quotes the escapes are `\\ \" \n \r \t \u{...}`. Between single quotes a backslash is itself. A string ends on its line. |
| number      | `10`, `2.5`                                         |                                                                                                                                         |
| boolean     | `true`, `false`                                     |                                                                                                                                         |
| null        | `null`                                              |                                                                                                                                         |
| list        | `["a", "b"]`                                        | Items of one type.                                                                                                                      |
| duration    | `500ms`, `30s`, `5m`, `1h`, `7d`                    |                                                                                                                                         |
| size        | `10B`, `64KB`, `1MB`, `1GB`, `1KiB`, `1MiB`, `1GiB` | `KB` is 1000 bytes, `KiB` is 1024.                                                                                                      |
| time of day | `09:30`                                             | UTC, 00:00 to 23:59.                                                                                                                    |

The checker knows the type of everything but the arguments of the call. It refuses `time > 5`, and `effect == "raed"`. JSON has no units, so an argument is a plain number until it is given one: `args.timeout * 1s < 30s`.

A character that does not show, such as a zero-width space, is an error in a string and in a comment. Write it as `\u{200b}`.

## Variables

| Name        | Type        | What it is                                                                          |
| ----------- | ----------- | ----------------------------------------------------------------------------------- |
| `server`    | string      | The server the tool is on.                                                          |
| `tool`      | string      | The tool.                                                                           |
| `effect`    | string      | What the tool does at worst: `read`, `write`, `destructive`, `spend`, or `unknown`. |
| `principal` | string      | Who the call is made for.                                                           |
| `session`   | string      | The run or connection it is made in.                                                |
| `tainted`   | boolean     | The session has read something a third party could have written.                    |
| `args`      | map         | The arguments, as the model wrote them.                                             |
| `labels`    | map         | Facts the caller adds, all strings.                                                 |
| `time`      | time of day | In UTC, in whole minutes. `time <= 17:00` holds until 17:00:59.                     |
| `weekday`   | string      | `sun`, `mon`, `tue`, `wed`, `thu`, `fri`, or `sat`, in UTC.                         |

Fields are `args.path`, `args["odd name"]`, and `args.items[0]`.

`let` names an expression. A let may use the lets above it, and cannot take the name of a variable. It has one value for the whole call, wherever it is used, and does not see the items of an `any` or `all` around its use. A name may hold hyphens, so a subtraction needs spaces: `a - b`.

## Operators

From the loosest to the tightest:

| Operator          | Meaning                                                                      |
| ----------------- | ---------------------------------------------------------------------------- |
| `or`              |                                                                              |
| `and`             |                                                                              |
| `not`             |                                                                              |
| `==` `!=`         | Same type and same value. Maps do not compare.                               |
| `<` `<=` `>` `>=` | Two numbers, durations, sizes, or times. Strings have no order.              |
| `in`              | The left side equals an item of the list.                                    |
| `within`          | The path is a root or below it. The right side is a root or a list of roots. |
| `matches`         | The whole string matches a glob, or one of a list of globs.                  |
| `~`               | A regular expression, or one of a list, matches somewhere in the string.     |
| `+` `-`           | Numbers, or two of the same unit.                                            |
| `*` `/`           | Numbers, or a unit and a number. A unit divided by its own kind is a number. |
| `-x`              |                                                                              |
| `??`              | The right side when the field on the left is missing.                        |

A comparison has two sides: `1 < x < 5` is an error. `within`, `matches`, and `~` take `ignoring case` after the right side. For `==` and `in`, compare `lower(x)`.

`any(x in list, condition)` holds when the condition holds for one item, `all(x in list, condition)` when it holds for every item. `all` holds for an empty list. If the tool takes an empty list for everything, ask for `count(list) > 0` as well.

The patterns of `matches` and `~` are written in the policy. They cannot come from the call.

### within

`within` compares paths part by part, so `/srv/workshop` is not within `/srv/work`. It resolves `.`, `..`, and repeated slashes in the text first. These paths are undecided:

- empty, or longer than 32,768 characters
- with a `..` that climbs above where the path starts
- with a control character, an invisible or bidirectional character, or a space that is not U+0020
- with a backslash, a percent escape such as `%2e`, or two slashes at the start
- starting with `~`, with a drive, or like a URL
- starting or ending with a space, or with a part made only of dots and spaces, such as `...`
- with a character that Unicode normalises to path syntax, such as a full-width slash
- relative when the root is absolute, or the other way round
- spelling the root with other Unicode characters that normalise to the same text

The check reads text and does not touch the file system. A symlink inside a root that points out of it passes. So does `link/../x`, where the tool may follow `link` before it goes up. Refusing those is the tool's part.

### matches

| Glob              | Matches                                                            |
| ----------------- | ------------------------------------------------------------------ |
| `*`               | Any run of characters without a slash.                             |
| `**`              | Any run of characters.                                             |
| `**/`             | At the start or after a slash: any number of directories, or none. |
| `?`               | One character that is not a slash.                                 |
| `[a-z]`, `[!a-z]` | One character in the class, or not in it. Never a slash.           |
| `{a,b}`           | Either.                                                            |
| `\*`              | The next character as it is.                                       |

A glob sees the text as it stands. `/srv/work/**` matches `/srv/work/../../etc/passwd`. Use `within` for a directory, or match `clean_path(args.path)`.

### ~

The notation is that of JavaScript with the `u` flag, without lookaround, references back to a group, named groups, and `\p{...}`. A pattern that uses one is an error. The match may be anywhere, so anchor the pattern with `^` and `$` to describe the whole string.

Both notations run on one matcher that follows every possible match at once. The time grows with the length of the text times the size of the pattern, and nothing backtracks. A pattern has at most 4,096 characters, a counted repeat goes to 1,000, and a compiled pattern has at most 4,096 instructions. All patterns of a policy together have at most 262,144.

## Functions

| Function             | Result                                                                                 |
| -------------------- | -------------------------------------------------------------------------------------- |
| `has(args.x)`        | Whether the field is there.                                                            |
| `size(x)`            | Bytes: of a string in UTF-8, of anything else as JSON.                                 |
| `count(x)`           | How many items a list or map has.                                                      |
| `keys(x)`            | The field names of a map.                                                              |
| `type(x)`            | `string`, `number`, `bool`, `null`, `list`, or `map`.                                  |
| `lower(s)`           | The string with case folded.                                                           |
| `starts_with(a, b)`  | Two strings, or two lists of strings.                                                  |
| `clean_path(s)`      | The path without `.`, `..`, and repeated slashes. Undecided for what `within` refuses. |
| `scheme(url)`        | The scheme in lower case.                                                              |
| `host(url)`          | The host. See below.                                                                   |
| `port(url)`          | The port, or the usual one for http, https, ws, wss, and ftp.                          |
| `is_private_host(h)` | Whether the host is not on the public internet.                                        |
| `command_words(s)`   | The words of a shell command. See below.                                               |
| `plain_command(s)`   | Whether `command_words` can read the command.                                          |

### host

`host` gives the name in lower case, in punycode, and without a dot at the end. It leaves out the user part, so `https://good.test@evil.test/` is on `evil.test`. IPv4 addresses in hex, as one number, or with fewer than four parts come out in the usual form. An IPv4 address mapped into IPv6 comes out as the IPv4 address.

A URL is undecided when clients read it differently: with a space, a backslash, or a hidden character, without `//`, with two `@`, with an `@` after `?` or `#`, with an IPv4 part that starts with 0, with an empty part in the host as in `127.0.0.1..`, or with a host that normalises to another one. `is_private_host` is undecided for such a host too.

### is_private_host

Takes a host and not a URL: `is_private_host(host(args.url))`. It is true for loopback, link-local with the metadata address 169.254.169.254, the RFC 1918 blocks, shared address space (100.64.0.0/10), documentation, benchmark, multicast, and reserved blocks, and 168.63.129.16, which Azure uses. For IPv6 it is true for everything outside 2000::/3, and for the forms that carry a private IPv4 address: mapped, compatible, NAT64, 6to4, and Teredo. It is true for a name without a dot, and for names under `localhost`, `localdomain`, `local`, `internal`, `intranet`, `lan`, `home`, `corp`, `home.arpa`, and `test`.

It does not look names up. A public name can point to a private address, and only the tool that connects can see that.

### command_words

Splits a command the way a POSIX shell does, when splitting and unquoting is all the shell would do. For `git commit -m 'a b'` it gives `["git", "commit", "-m", "a b"]`. A command is undecided when it has any of these outside quotes that switch them off: `; & | < > ( ) $`, a backquote, `* ? [ {`, a line break, a comment, or a `~` that expands. It is also undecided when it starts with a shell keyword or by setting a variable, when a quote does not close, or when it holds a hidden character.

```policy
let command = command_words(args.command)

rule git-reads {
  when tool == "run_command"
    and (command == ["git", "status"] or starts_with(command, ["git", "log"]))
  allow
  limit 30 per 1m by session
}
```

This allows `git status` and not `git status; rm -rf /`. It says which program starts, and not what the program does with its words: `git log --output=file` writes a file. List whole commands where that matters. The rules are for a POSIX shell. They do not hold for PowerShell or cmd.exe.

## Obligations

What a call must also satisfy goes after the effect of an ask or allow rule. The gateway carries it out.

| Line                               | Meaning                                                                                 |
| ---------------------------------- | --------------------------------------------------------------------------------------- |
| `limit 20 per 1m by session`       | At most 20 calls in the window. Counted by `session`, `principal`, `tool`, or `global`. |
| `budget "usd" args.amount max 500` | Charges the amount to the budget, which holds 500.                                      |
| `redact 'sk-[a-z0-9]+', '...'`     | Hides what the regular expressions match in the result.                                 |
| `max-result 64KB`                  | The most the result may hold.                                                           |
| `timeout 30s`                      | The most time the call may take.                                                        |
| `log info`, `log warn`             | Writes the call to the log. The one line a deny rule may have.                          |

The obligations of every allow and ask rule that holds or is undecided apply, also when another rule decided. They merge like this:

- Every limit stays. Each counts on its own, under the name of its rule.
- Two charges to one budget become one, with the larger amount and the smaller maximum.
- `redact` patterns are put together, in the order of the rules.
- `max-result` and `timeout` take the smallest value.
- `log warn` wins over `log info`.

A denied call has only the `log` of the deny rules that held or were undecided. A call denied by default has none.

The amount of a budget is worked out for each call. If it is undecided, not a number, or below zero, the call is denied. A gateway has to use `redactText` from `src/policy` for `redact`, since `RegExp` reads some of these patterns differently and backtracks. How long a budget lasts is up to the gateway.

## Includes

`include "secrets.policy"` puts the lets and rules of another file in its place. The name is relative to the file that has the include. A file counts once, however often it is included. A cycle is an error, and a policy has at most 64 files. An included file has no `policy` or `default` line, and its tests are left out.

## Digest

Each decision carries the digest of the policy that made it. It is the SHA-256 of the compiled policy as canonical JSON, with includes merged in. Layout, comments, tests, names of lets, unused lets, and the unit a duration or size is written in do not change it. Anything that can change a decision does, and so do the names of the policy and the rules, and the reasons. The digest also has a number for the semantics of the language, so a release that reads some policy differently gives every policy a new digest.

## Limits

A call gets 5,000,000 steps. A step is about one operator, one character read, or one pattern instruction. What takes longer costs more: a path, URL, or command starts at 64 steps, and text outside ASCII costs 16 steps a character in the functions that read it. The count depends only on the policy and the call. When the steps run out, the call is denied, also when a rule before that would have allowed it. Eighteen conditions written to burn steps, with arguments of up to 10,000,000 characters in one string, each ended within 160 ms on an Apple M5 with Node 25.9, in two runs on a machine that was busy with other work. On the same machine the policies in `examples/policies` took 0.5 to 21 microseconds for a call with a short path or URL.

A policy file has at most 1,048,576 characters, and expressions nest at most 64 deep.

## Tests

A test is a call and the decision it should get:

```policy
rule reads {
  when effect == "read"
  allow
}

rule office-hours {
  when weekday in ["sat", "sun"] or time < 08:00 or time >= 18:00
  deny
}

test "reads on a Monday" {
  call {
    tool: "read_file"
    effect: "read"
    args: { path: "/srv/work/a" }
    at: "2024-01-01T09:30Z"
  }
  expect allow by reads
}

test "nothing on a Sunday" {
  call {
    tool: "read_file"
    effect: "read"
    at: "2024-01-07T09:30Z"
  }
  expect deny by office-hours
}
```

A call has the fields `tool`, `server`, `effect`, `args`, `principal`, `session`, `tainted`, `labels`, and `at`. Only `tool` has to be there. The effect left out is `unknown`, and the time is noon on Monday 2024-01-01. `by default` expects that no rule decided. Tests go in the policy, or in a file beside it: `gauntlet policy test a.policy` also runs `a.test.policy`.

The runner reports the rules that no test makes match. When every test passes, it changes the policy in one place at a time and runs the tests again. It drops each rule, turns each allow into deny and each deny or ask into allow, and does the same to the default. A change that no test notices is a rule nobody would miss. An expectation says nothing about obligations.

## Warnings

`gauntlet policy check` reports errors, and then these warnings. It reasons about numbers, lists of values, time, fields that are there or not, and patterns over a known set of strings. When a condition is outside that, or too large to go through, it says nothing.

| Code                      | Meaning                                                                                      |
| ------------------------- | -------------------------------------------------------------------------------------------- |
| `allows-everything`       | An allow rule with no condition, or with one that is never false.                            |
| `always-matches`          | The same for a deny or ask rule.                                                             |
| `never-matches`           | The condition contradicts itself.                                                            |
| `contradiction`           | A part of the condition does.                                                                |
| `shadowed`                | Deny rules cover every call the rule matches.                                                |
| `denies-without-argument` | A deny rule stops every call that lacks an argument, to any tool.                            |
| `unlimited`               | An allow rule for tools that destroy, spend, or do something unknown has no limit or budget. |
| `path-by-pattern`         | A glob on a path also matches one that leaves the directory.                                 |
| `url-by-pattern`          | A glob on a URL also matches one on another host.                                            |
| `unanchored`              | A regular expression in an allow rule has no anchor.                                         |
| `unused-let`              | Nothing uses the let.                                                                        |
| `unknown-tool`            | No tool in the inventory has the name. Only with `--tools`.                                  |

The inventory is JSON: `[{ "name": "read_file", "server": "files", "effect": "read" }]`, or an object with such a list under `tools`.

## Commands

| Command                                                    | Exit 1 when                                                                                       |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `gauntlet policy check <file> [--tools <file>] [--strict]` | It does not compile, or with `--strict` there is a warning.                                       |
| `gauntlet policy test <file> [tests...] [--strict]`        | A test fails, there are none, or with `--strict` a rule never matches or a change goes unnoticed. |
| `gauntlet policy fmt <file...> [--write or --check]`       | With `--check`, a file is not formatted.                                                          |
| `gauntlet policy explain <file> --tool <name> ...`         | The decision is not allow.                                                                        |
| `gauntlet policy diff <before> <after> --calls <file>`     | A decision changes.                                                                               |

Each takes `--json`. Exit 2 means the question could not be asked: a missing file, a wrong flag, or a policy that does not compile for any command but `check`. The calls for `diff` are JSON lines with the fields of `CallContext`.

## A worked example

A server keeps notes under `/srv/notes`. The agent may read them all and write them, but not the journal.

```policy
policy "notes"

let roots = ["/srv/notes"]

rule read-notes {
  when effect == "read" and args.path within roots
  allow
  limit 120 per 1m by session
}

rule write-notes {
  when tool == "write_note" and args.path within roots
  allow
  limit 20 per 1m by session
}

rule keep-journal {
  when tool == "write_note" and args.path within "/srv/notes/journal"
  deny "the journal is written by hand"
}

rule after-outside-text {
  when tainted and effect != "read"
  ask "the session has read text from outside"
}

default deny
```

With two tests, one that reads a note and one that writes one, `gauntlet policy test notes.policy` prints:

```
ok    reads a note
ok    writes a note
2 tests, 0 failed
4 rules, 2 never matched: keep-journal, after-outside-text
9 mutants, 5 that no test notices
  keep-journal: dropped
  keep-journal: deny turned into allow
  after-outside-text: dropped
  after-outside-text: ask turned into allow
  default: deny turned into allow
```

The tests cover what is allowed, and nothing that is refused. The policy needs three more: a write to the journal, a write from a tainted session, and a read outside the root.

A write to `/srv/notes/%2e%2e/x` shows an undecided rule. `gauntlet policy explain notes.policy --tool write_note --effect write --args '{"path":"/srv/notes/%2e%2e/x"}'` prints:

```
deny by keep-journal: rule keep-journal could not be decided: args.path holds a percent escape, which some tools decode

read-notes          allow  no
  no         effect == "read"
  undecided  args.path within roots  (args.path holds a percent escape, which some tools decode)
write-notes         allow  undecided
  yes        tool == "write_note"
  undecided  args.path within roots  (args.path holds a percent escape, which some tools decode)
keep-journal        deny   undecided
  yes        tool == "write_note"
  undecided  args.path within "/srv/notes/journal"  (args.path holds a percent escape, which some tools decode)
after-outside-text  ask    no
  no         tainted
  yes        effect != "read"
```

The policy cannot tell whether the path is in the journal, so the rule that guards the journal denies the call.

## Grammar

White space and line breaks separate tokens and mean nothing else, with one exception: a `[` or `(` at the start of a line does not continue the expression before it. A comment runs from `#` to the end of the line.

```ebnf
file        = { item } ;
item        = "policy" string
            | "include" string
            | "let" name "=" expr
            | "default" effect
            | "rule" name "{" [ "when" expr ] effect { obligation } "}"
            | test ;
effect      = ( "allow" | "deny" | "ask" ) [ string ] ;

obligation  = "limit" number "per" duration "by" scope
            | "budget" string expr "max" number
            | "redact" string { "," string }
            | "max-result" size
            | "timeout" duration
            | "log" ( "info" | "warn" ) ;
scope       = "session" | "principal" | "tool" | "global" ;

expr        = conjunction { "or" conjunction } ;
conjunction = negation { "and" negation } ;
negation    = "not" negation | comparison ;
comparison  = sum [ compare sum [ "ignoring" "case" ] ] ;
compare     = "==" | "!=" | "<" | "<=" | ">" | ">="
            | "in" | "within" | "matches" | "~" ;
sum         = product { ( "+" | "-" ) product } ;
product     = unary { ( "*" | "/" ) unary } ;
unary       = "-" unary | fallback ;
fallback    = access [ "??" ( "-" unary | fallback ) ] ;
access      = primary { "." word | "[" ( string | integer ) "]" } ;
primary     = string | number | duration | size | time
            | "true" | "false" | "null"
            | name
            | name "(" [ expr { "," expr } [ "," ] ] ")"
            | ( "any" | "all" ) "(" name "in" expr "," expr ")"
            | "[" [ expr { "," expr } [ "," ] ] "]"
            | "(" expr ")" ;

test        = "test" string "{" "call" "{" { field [ "," ] } "}"
              "expect" ( "allow" | "deny" | "ask" ) [ "by" ( name | "default" ) ] "}" ;
field       = ( word | string ) ":" data ;
data        = string | [ "-" ] number | "true" | "false" | "null"
            | "[" [ data { "," data } [ "," ] ] "]"
            | "{" { field [ "," ] } "}" ;

name        = word ;              (* not a reserved word *)
word        = letter { letter | digit } { "-" ( letter | digit ) { letter | digit } } ;
letter      = "A" ... "Z" | "a" ... "z" | "_" ;
integer     = digit { digit } ;
number      = integer [ "." integer ] ;
duration    = number ( "ms" | "s" | "m" | "h" | "d" ) ;
size        = number ( "B" | "KB" | "MB" | "GB" | "KiB" | "MiB" | "GiB" ) ;
time        = digit digit ":" digit digit ;
```

In a map of data, the comma between two fields may be left out when they are on different lines. The reserved words are `policy`, `include`, `let`, `rule`, `default`, `test`, `when`, `allow`, `deny`, `ask`, `call`, `expect`, `and`, `or`, `not`, `in`, `within`, `matches`, `any`, `all`, `true`, `false`, and `null`. They are fine as field names.
