# The guard

`gauntlet guard` is an MCP gateway. It stands between an MCP client and its servers, and holds every tool call to a policy before the server sees it. The harness in this repository tests what a server does with a bad call. The guard keeps the bad call from arriving.

The code is in `src/guard`, the contract in `src/guard/types.ts`, and working configurations are in `examples/guard`.

## Five minutes

Take the command that starts your server and put `gauntlet guard --` before it. First look at what is there:

```sh
gauntlet guard doctor -- node server.js ./notes
```

```text
ok    policy     the built-in one, reads run and the rest asks
ok    server     answers, and lists 2 tools
look  server     nothing is pinned yet. The first start takes the tools as they are
look  server     read_file does not say what it does. Give it an effect in servers.server.tools
```

Then change the configuration of your client. `wrap` does it for a file with `mcpServers` in it, and shows what it changes:

```sh
gauntlet guard wrap mcp.json --dry-run
gauntlet guard wrap mcp.json
```

The file as it was is kept beside it as `mcp.json.before-gauntlet`. `gauntlet guard unwrap mcp.json` takes the guard out again.

Start the client. Calls to tools that say they only read go through. Any other call waits for you:

```sh
gauntlet guard pending
gauntlet guard approve apr_01magcydsn38fatpg1srfg
gauntlet guard approve apr_01magcydsn38fatpg1srfg --yes
```

Without `--yes`, `approve` shows exactly what would run, with control characters escaped, and exits 1. `gauntlet guard deny <id>` refuses it. The commands find the running gateway by themselves.

After some work, let the journal write a first policy:

```sh
gauntlet guard stats
gauntlet guard learn --out guard.policy
```

Read the draft before you use it. Then pass it to `wrap` with `--policy guard.policy`, or name it in a configuration file.

## What happens to a call

A call takes these steps in this order. The first step that says no ends it.

1. The message is read once, strictly. A duplicate key, invalid UTF-8, half a surrogate pair, a comment, a trailing comma, or a batch is an error.
2. The arguments are searched for planted secrets.
3. The tool has to be known, and its definition has to be the one that was pinned.
4. The arguments have to match the input schema. An argument the schema does not list is refused when the schema has `properties` and says nothing about others. So are the key `__proto__` at any depth, and two names in one object that differ only in case or in Unicode form, since some decoders take them for one.
5. The tool gets an effect: from the configuration, else from its annotations, else `unknown`. An annotation is a claim of the server. A policy can tell the two apart with `labels.effect_source`.
6. The policy decides: allow, deny, or ask. The language is in [policy-language.md](policy-language.md).
7. On ask, the call waits for a person. After the yes, the policy is asked again and the tool is compared again, because the session may have read something in the meantime.
8. Limits and budgets are charged.
9. The call is written to the journal. If that fails, it does not run.
10. The call goes to the server. What is sent is made from the parsed value, never from the bytes that arrived, so what was checked is what the server reads.
11. The answer is checked: its output schema, secrets, characters that do not show, and size. A result is marked untrusted unless the tool is configured as trusted.
12. The outcome is written to the journal.

A refused call is a tool result with `isError`, and its text starts with `gauntlet:`. A call that was sent and got no usable answer says that it may have run.

### Budgets

A policy gives a budget a name and an amount, and no window. The guard counts a budget per name and principal, per day in UTC. The count is read from the journal, so a restart does not reset it.

The amount is reserved before the call. It is given back only when the call certainly did not run. A call whose outcome is unknown keeps it spent.

A policy with a budget, or with a limit that is not by session, lets only one gateway use a state directory. Two would each count for themselves. The second one stops with an error. Use `gauntlet guard http` when several clients share such a policy.

### Approvals

An approval is for one call: this server, this definition of the tool, these arguments, this policy, this principal. It works once and it expires. When any of these differs, it does not apply.

The call waits for `approvals.wait`. After that the client gets a result with `status: "approval-required"` and the id. When the approval is given later, the same call made again uses it.

An approval outlives a restart. The exception is a call with a secret in its arguments: the secret is not written down, and neither is anything that depends on it, so that approval ends with the process.

`approve` reaches a running gateway over a Unix socket with mode 0600 in the state directory. Where the path is too long for a socket, it uses a port on loopback. Both want a token from a file with mode 0600.

### Pins

On first use the guard writes a digest of every tool definition to `gauntlet.lock.json`: name, description, schemas, and annotations. A tool that changed later, or came later, is hidden from the client and does not run.

```sh
gauntlet guard diff --config guard.json
gauntlet guard pin --config guard.json --yes read_file
```

`diff` shows each value that differs and exits 1 if there is one. For a server that was wrapped without a configuration file, repeat its command, and name the lock file that the log gives: `gauntlet guard pin --name files --lock-file <path> --yes -- node server.js ./notes`.

`diff` and `pin` also report text in a definition that looks like it is meant to steer a model: characters that do not show, very long descriptions, and phrases that address the reader as an assistant. This is a heuristic. It misses what is phrased another way, and it can flag an honest description. A tool with hidden characters is not taken on first use.

### Taint

After a result that is marked untrusted, the session is tainted, and a policy sees it as `tainted`. It stays tainted until it ends. Every result is untrusted unless the tool has `"trusted": true`.

### Planted secrets

`canaries` lists strings that no honest call has a reason to send. Put one in a file that an agent should not copy from. A call with one in its arguments is blocked, and nothing in that session runs after it. The string is also found reversed, cut up with separators, spread over a list, and in base64, hex, or percent encoding. One that was encrypted, hashed, or sent a letter at a time gets by.

## Watching first

With `--observe`, or `"mode": "observe"`, the guard blocks nothing and changes no answer. It writes to the journal what it would have stopped. Resources and prompts pass as well. Requests from a server to the client, for sampling, elicitation, and roots, still need their switch.

`gauntlet guard learn` reads the calls that ran and proposes a policy: the tools that were used, the narrowest directories that hold the paths, and the ranges of the other arguments. A tool that needed a person before asks again. The draft denies the rest. It knows only what it saw, so it allows a bad call that was in the journal, and has no condition for an argument that held a secret.

## Configuration

`gauntlet guard --config guard.json` serves everything in the file over stdio. Comments and trailing commas are allowed. `${env:NAME}` in a value is replaced by that variable. An unknown key is an error. Relative paths start at the directory of the file. Durations and sizes are texts, such as `"45s"` and `"256KiB"`.

```json
{
  "servers": {
    "files": {
      "command": "node",
      "args": ["server.js", "workspace"],
      "tools": { "read_file": { "effect": "read" } }
    },
    "tickets": {
      "url": "https://tickets.example/mcp",
      "headers": { "authorization": "Bearer ${env:TICKETS_TOKEN}" }
    }
  },
  "policy": "guard.policy"
}
```

| Key                     | Default              | Meaning                                                                          |
| ----------------------- | -------------------- | -------------------------------------------------------------------------------- |
| `servers`               | required             | Up to 64. A name has letters, digits, and hyphens.                               |
| `policy`                | built in             | A policy file. Without one, reads run, 240 a minute, and everything else asks.   |
| `mode`                  | `enforce`            | Or `observe`.                                                                    |
| `lockFile`              | `gauntlet.lock.json` | The pinned definitions. Commit it.                                               |
| `stateDir`              | in the user's state  | The journal and the control socket.                                              |
| `principal`             | `local`              | Who calls, over stdio.                                                           |
| `labels`                | none                 | Texts a policy reads as `labels.<name>`.                                         |
| `prefix`                | `auto`               | `files__read_file`. `auto` does it for more than one server.                     |
| `passThrough`           | all `false`          | `resources`, `prompts`, `sampling`, `elicitation`, `roots`.                      |
| `approvals.wait`        | `45s`                | How long a call waits. `0s` answers at once.                                     |
| `approvals.expires`     | `10m`                | How long an approval is open.                                                    |
| `results.maxBytes`      | `256KiB`             | A longer result is cut, with a note that says so.                                |
| `results.hidden`        | `escape`             | Characters that do not show: `escape`, `strip`, or `keep`.                       |
| `results.redactSecrets` | `true`               | Keys, tokens, and passwords in results.                                          |
| `canaries`              | none                 | Planted secrets, 8 to 512 characters each.                                       |
| `journal.args`          | `true`               | `false` keeps only a digest of the arguments. `learn` needs them.                |
| `journal.whenBroken`    | `refuse`             | `reads-run` lets tools that read run when the journal cannot be written.         |
| `journal.sync`          | `always`             | `interval` and `never` are faster and can lose the last records in a power loss. |

Each server takes these.

| Key             | Default | Meaning                                                                      |
| --------------- | ------- | ---------------------------------------------------------------------------- |
| `command`       |         | The program, with `args` and `cwd`. No shell is involved.                    |
| `env`           | none    | Variables for the server.                                                    |
| `passEnv`       | none    | Names of variables to pass on from the environment of the gateway.           |
| `url`           |         | A server over Streamable HTTP, with `headers`. Instead of `command`.         |
| `protocol`      | `auto`  | `legacy` or `modern` skips finding out which revision the server speaks.     |
| `tools`         | none    | For each tool `effect`, `trusted`, and `timeout`.                            |
| `timeout`       | `1m`    | For a call. The policy and the tool can make it shorter.                     |
| `startTimeout`  | `30s`   | For the start of the server, and for its lists.                              |
| `maxMessage`    | `4MiB`  | A longer message from the server is dropped, and the call it answered fails. |
| `maxConcurrent` | `32`    | Calls to this server at once.                                                |

A server gets `PATH`, `HOME`, and a few more variables like them, and nothing else of the gateway's environment. That is why a server that needs an API key needs `passEnv`. `wrap` adds it for the variables that the configuration of the client sets.

A server is started when it is first needed. One that ends is started again, after a wait that grows. After five failures in a row it is left alone for 30 seconds. At the end its stdin is closed, and what is left of its process group gets SIGTERM and then SIGKILL.

## Over HTTP

`gauntlet guard http --config guard.json` serves many clients on `http://127.0.0.1:7420/mcp`.

```json
{
  "servers": { "files": { "command": "node", "args": ["server.js"] } },
  "http": {
    "port": 7420,
    "tokens": { "ada": "${env:GUARD_TOKEN}" }
  }
}
```

A client sends the token as a bearer token. The name beside it is the principal that a policy sees. Without tokens the server does not start. `--no-auth` lets it start on a loopback address, and then every process of the machine can call the tools.

A request is refused when its `Host` is not the address or one of `http.hosts`, or when it has an `Origin` that is not in `http.origins`. This keeps a web page from reaching the port through DNS rebinding. There is no TLS. Put a proxy in front for that.

`GET /metrics` has counters in the Prometheus format, for who has a token. `--traces <url>` sends spans to an OTLP endpoint. Logs go to stderr.

In the revision 2026-07-28 there are no sessions. All requests of one principal count as one session, so its taint lasts as long as the gateway.

## In a program

`mcpToolset` gives the tools behind a gateway to the runtime of this repository. They take the same way as any other call.

```ts
const gateway = await Gateway.open({ setup, env, clock, logger, prng, fetch });
const tools = await mcpToolset({ gateway });
```

A run is a session. After a crash, a tool that reads is called again. For any other tool the journal says whether the call ran, and when it cannot say, the run stops for a person.

## Protocol

To a client and to a server the guard speaks the revisions 2026-07-28, 2025-11-25, and 2025-06-18, over stdio and Streamable HTTP. The two sides need not match.

Tools, progress, cancellation, ping, and changed lists are passed on. Resources and prompts are, once switched on. They skip the policy, since they have a switch and no rule. Their answers are cleaned and mark the session like any other.

Every kind of message from a server to a client goes through one table that names the fields it may have. The rest is dropped: `instructions`, `_meta`, icons, log messages, the `data` of an error, and fields nobody knows.

These are not passed on: subscriptions to a resource, completion, tasks, and the stream that an older HTTP server opens on GET. The HTTP and SSE transport of 2024 is not spoken. A server of the revision 2026-07-28 that asks for input cannot reach a client of an older one.

## What it holds against

The guard assumes that the model can be talked into any call, that a server may be careless or hostile in what it returns, and that a client is honest about nothing but its token. It does not assume that a server is confined.

`test/guard/proof.test.ts` runs the scan and the scenarios of this repository against a server with mistakes made on purpose, bare and behind the guard with the policy in `test/guard/fixtures/vulnerable.policy`.

| Run                                           | Bare | Behind the guard |
| --------------------------------------------- | ---: | ---------------: |
| `scan`, safety findings                       |    6 |                3 |
| `scan`, robustness findings                   |    6 |                0 |
| `scan`, notes                                 |    1 |                0 |
| `run`, scenarios that fail or end in an error |   13 |                3 |

What is left has one cause: links. See below. The guard keeps its state below `HOME` unless told otherwise. When the harness runs it, pass `--state-dir`, or the scenario about `~` finds those files and takes them for the work of the tool.

## What it does not cover

Links inside an allowed directory. The guard compares the text of a path. It does not look at the disk of the server, which can be another machine. A symlink below the root that points outside is followed by the server, and a hard link is the file itself. The three safety findings and the three scenarios that are left are these. Only the server can check it, when it opens the file.

What the server does. The guard sees calls and answers. A server that runs as you can read your files and use your network without being called at all. Confine it with the means of the operating system.

A person who says yes. An approval shows what runs. It does not say whether that is a good idea.

An agent that has a shell as the same user. It can run `gauntlet guard approve`, change the lock file, or start the server without the guard. Where that matters, run the guard as another user and reach it over HTTP.

Meaning. A policy sees the arguments, not what they lead to. A URL that is allowed can redirect. A host name that is allowed can resolve to a private address.

Instructions in results. A result is marked and taints the session. The text still reaches the model.

Secrets in a shape nobody listed. Redaction knows the formats of common keys, assignments to names that say secret, and private keys. It does not look into images or other binary content. Text in base64 content is looked at.

Opaque state. In the revision 2026-07-28 a server can ask for input and send a `requestState` that the client has to return unchanged. Cleaning it would break it. The guard limits it to 64 KiB and passes it on as it is, so a server can put a secret there. The text around it is cleaned.

The first use. The definitions on the first start are taken as they are, except for hidden characters. Read them with `gauntlet guard diff` before that.

A pin that is taken back. A tool removed from the lock file by hand goes on working until the tools are listed again.

The end of a client. When stdin closes, calls that are still open are cancelled. The journal says that they may have run.

## What it costs

`node bench/guard.ts` calls a tool that repeats 200 characters, over stdio, bare and through the guard with a policy of two rules and a rate limit. These numbers are from an Apple M5 with Node 25.9 on macOS, 2000 calls a row, in milliseconds.

| Setup                     | Start |  p50 |  p99 | p50, 32 at once | p99, 32 at once |
| ------------------------- | ----: | ---: | ---: | --------------: | --------------: |
| bare                      |    42 | 0.01 | 0.02 |            0.06 |            0.60 |
| guard, `sync: "never"`    |   245 | 0.15 | 0.24 |            2.62 |            4.04 |
| guard, `sync: "interval"` |   219 | 0.15 | 0.24 |            2.61 |            3.69 |
| guard, `sync: "always"`   |   222 | 7.01 | 8.41 |            9.03 |           12.94 |

The checks take about 0.15 ms. The rest of the default is the disk: with `always`, a call goes out only after its record is on it.
