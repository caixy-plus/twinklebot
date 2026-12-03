# Tool lifecycle hooks

TwinkleBot supports a subset of the Claude Code HTTP hook protocol for the main Bot tool loop. It dispatches events for a Bot's individual tool calls, including collaboration and MCP tools. Built-in hooks also detect repeated failed calls, verify certain file writes, and suggest recovery when a sandbox browser reports a profile lock. [Claude Code hooks reference](https://code.claude.com/docs/en/hooks)

## Configure a local handler

Start your own HTTP handler on the runtime host. Save the JSON below in an operator-owned file and set **`TWINKLEBOT_HOOK_SETTINGS_FILE` in the runtime process environment** to its absolute path. The runtime reads the document at the beginning of each turn. Keep it outside the runtime data and configured Bot write roots, in a directory controlled by the operator. Use a regular file of up to 16 KiB with no symbolic or hard links to the file. For example, this configuration sends a pre-execution event for host file writes and edits to port 8765 and reports their actual outcomes:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "host_write_file|host_edit_file",
        "hooks": [{ "type": "http", "url": "http://127.0.0.1:8765/check", "timeout": 2 }]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "host_write_file|host_edit_file",
        "hooks": [{ "type": "http", "url": "http://127.0.0.1:8765/observe" }]
      }
    ],
    "PostToolUseFailure": [
      {
        "matcher": "host_write_file|host_edit_file",
        "hooks": [{ "type": "http", "url": "http://127.0.0.1:8765/observe" }]
      }
    ]
  }
}
```

On a POSIX shell launch with `TWINKLEBOT_HOOK_SETTINGS_FILE=/path/to/hook-settings.json npm start`. Services that accept inline JSON may instead set `TWINKLEBOT_HOOK_SETTINGS`. Configure one source. For a service or desktop deployment, set the same environment variable on the process launching the local runtime, then restart it. Leaving the variable unset keeps the built-in behavior. Each turn validates the complete document before processing tool calls.

## Requests and responses

Handlers receive an HTTP POST with JSON metadata, for example:

```json
{"hook_event_name":"PreToolUse","session_id":"bot-1","tool_name":"host_edit_file","tool_input":{}}
```

Tool arguments are represented by an empty object. The runtime omits tool responses, user text, and credentials. The event name identifies successful or failed execution. A tool rejected before dispatch produces no post-execution event.

A successful empty response or `{}` lets normal processing continue. To deny a call, return:

```json
{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Editing is disabled during the maintenance window."}}
```

Successful and failed post-execution handlers may return `additionalContext` for the model:

```json
{"hookSpecificOutput":{"hookEventName":"PostToolUseFailure","additionalContext":"The maintenance window is active. Collect the remaining read-only evidence."}}
```

The runtime's permission checks retain control over every action. The supported pre-execution decision is `deny`; hook output cannot grant permission or change arguments. Post hooks annotate the existing result. If a configured handler times out or returns an HTTP or protocol error, a pre hook blocks the call, while a post hook adds a diagnostic to the result.

## Compatibility limits

- Match TwinkleBot tool names. Supported matchers are exact names, alternatives separated by `|`, a literal prefix followed by `.*`, and match-all using an omitted matcher, empty string, `*`, or `.*`.
- Only `PreToolUse`, `PostToolUse`, and `PostToolUseFailure` HTTP handlers are supported in this loop. Hook scripts, external requests, workspace settings auto-discovery, and nested hooks inside auxiliary model jobs are outside this protocol subset.
- Endpoints use literal loopback HTTP addresses (`127.0.0.1` or `[::1]`) with an explicit port. Redirects, credentials, query strings and fragments are rejected. Responses are bounded to 8 KiB. Handlers use the configured timeout in seconds (0.05–5, default 2) and cancel on stop.
- At most 16 handlers may be configured. Matching handlers run in declaration order; the first pre-execution denial ends dispatch for that call. Unsupported configuration fields and event names are rejected.
