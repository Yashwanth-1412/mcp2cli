---
name: mcp2cli-chrome-devtools
description: "Tools exposed by chrome-devtools via mcp2cli (37 tools)."
---

# mcp2cli-chrome-devtools

chrome-devtools — 37 tools available through `mcp2cli`.

## Command form

```sh
mcp2cli chrome-devtools <tool> --flag value
```

## Discovery

```sh
mcp2cli chrome-devtools --list
mcp2cli chrome-devtools --search <query>
mcp2cli chrome-devtools <tool> --help
```

## Routing guidance

- Canonical invocation: `mcp2cli chrome-devtools <tool> --flag value`.
- Inspect flags with `mcp2cli chrome-devtools <tool> --help` before composing calls.
- Pass nested or unusual parameters with `--req-json '<json>'` (or `--stdin`).
- Results are JSON on stdout: filter with `jq` before feeding another tool.
- Read-only tools (`get_console_message`, `get_css_styles`, `get_devtools_comments`, `list_console_messages`, `list_network_requests`, `list_pages`, `open_devtools`, `performance_analyze_insight`, `reveal_in_devtools`, `select_page`, `wait_for`) are safe for bulk CLI use and pipelines.
- Mutating tools: prefer precise single calls over bulk loops or retries.

## Piping results

```sh
mcp2cli chrome-devtools list_pages --format json | jq -r '.[] | select(.selected) | .id'
mcp2cli chrome-devtools select_page --page-id selected
mcp2cli chrome-devtools defaults chrome-devtools pageId=selected
mcp2cli chrome-devtools list_network_requests --page-id selected --format json | jq '.[] | {method, url, status}'
mcp2cli chrome-devtools evaluate_script --format json --fields <field>
mcp2cli chrome-devtools take_heapsnapshot --text | grep -oE '\[uid=[^]]+\]' | head
```

Python pattern (parse JSON; never scrape text lines):

```python
import json, subprocess
pages = json.loads(subprocess.run(["mcp2cli", "chrome-devtools", "list_pages", "--format", "json"], capture_output=True, text=True, check=True).stdout)
page_id = next(p["id"] for p in pages if p["selected"])
```

`evaluate_script` results are auto-parsed under `--format json` (fenced JSON is unwrapped), so `--fields` works on the parsed value.

Adjust the `jq` path to the tool's output shape; each reference lists the
top-level fields when the server advertises an output schema.

## Tools

| Tool | Summary |
| --- | --- |
| [`click`](references/click.md) | Clicks on the provided element |
| [`close_page`](references/close_page.md) | Closes the page by its index. The last open page cannot be closed. |
| [`drag`](references/drag.md) | Drag an element onto another element |
| [`emulate`](references/emulate.md) | Emulates various features on the target page. Each call replaces all emulation settings (except extraHttpHead… |
| [`evaluate_script`](references/evaluate_script.md) | Evaluate JavaScript inside the target page. The source can be provided inline or loaded from a local file. Re… |
| [`fill`](references/fill.md) | Type text into an input, text area or select an option from a <select> element. |
| [`fill_form`](references/fill_form.md) | Fill out multiple form elements (inputs, selects, checkboxes, radios) at once. ALWAYS prefer this tool over m… |
| [`get_console_message`](references/get_console_message.md) | Gets a console message by its ID. You can get all messages by calling list_console_messages. |
| [`get_css_styles`](references/get_css_styles.md) | Retrieve computed styles, matched CSS rules, inline styles (element.style), inherited styles, custom properti… |
| [`get_devtools_comments`](references/get_devtools_comments.md) | Retrieve user comments from the DevTools window for the page. If no comment is pending, waits up to timeout m… |
| [`get_network_request`](references/get_network_request.md) | Gets a network request by an optional reqid, if omitted returns the currently selected request in the DevTool… |
| [`handle_dialog`](references/handle_dialog.md) | If a browser dialog was opened, use this command to handle it |
| [`hover`](references/hover.md) | Hover over the provided element |
| [`lighthouse_audit`](references/lighthouse_audit.md) | Get Lighthouse scores, failing audits, and the DOM nodes they flag for accessibility, SEO, best practices, an… |
| [`list_console_messages`](references/list_console_messages.md) | List all console messages for the target page since the last navigation. |
| [`list_network_requests`](references/list_network_requests.md) | Lists the most recent requests for the target page since the last navigation. |
| [`list_pages`](references/list_pages.md) | Get a list of pages open in the browser. |
| [`navigate_page`](references/navigate_page.md) | Go to a URL, or back, forward, or reload. Use project URL if not specified otherwise. |
| [`new_page`](references/new_page.md) | Open a new tab and load a URL. Use project URL if not specified otherwise. |
| [`open_devtools`](references/open_devtools.md) | Open a DevTools window for the selected page. |
| [`performance_analyze_insight`](references/performance_analyze_insight.md) | Provides more detailed information on a specific Performance Insight of an insight set that was highlighted i… |
| [`performance_start_trace`](references/performance_start_trace.md) | Start a performance trace on the target webpage. Use to find frontend performance issues, Core Web Vitals (LC… |
| [`performance_stop_trace`](references/performance_stop_trace.md) | Stop the active performance trace recording on the target webpage. |
| [`press_key`](references/press_key.md) | Press a key or key combination. Use this when other input methods like fill() cannot be used (e.g., keyboard… |
| [`resize_page`](references/resize_page.md) | Requests the specified page dimensions. Chrome may enforce a minimum window size, so the resulting page dimen… |
| [`resolve_devtools_comment`](references/resolve_devtools_comment.md) | Append an agent reply to a DevTools comment thread and mark it as resolved. |
| [`reveal_in_devtools`](references/reveal_in_devtools.md) | Navigate DevTools to a specified panel and highlight a target DOM node or network request. The parameters uid… |
| [`screencast_start`](references/screencast_start.md) | Starts recording a screencast (video) of the target page. |
| [`screencast_stop`](references/screencast_stop.md) | Stops the active screencast recording on the target page. |
| [`select_page`](references/select_page.md) | Select a page as a context for future tool calls. |
| [`set_logpoints`](references/set_logpoints.md) | Set the complete set of logpoints of the selected page: logpoints not in the list are removed, new ones are a… |
| [`take_heapsnapshot`](references/take_heapsnapshot.md) | Capture a heap snapshot of the target page. Use to analyze the memory distribution of JavaScript objects and… |
| [`take_screenshot`](references/take_screenshot.md) | Take a screenshot of the page or element. |
| [`take_snapshot`](references/take_snapshot.md) | Take a text snapshot of the target page based on the a11y tree. The snapshot lists page elements along with a… |
| [`type_text`](references/type_text.md) | Type text using keyboard into a previously focused input |
| [`upload_file`](references/upload_file.md) | Upload a file through a provided element. |
| [`wait_for`](references/wait_for.md) | Wait for the specified text to appear on the selected page. By default, hidden text is also matched. Set visi… |
