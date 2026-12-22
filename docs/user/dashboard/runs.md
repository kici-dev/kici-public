---
title: Runs and logs
description: The run list, run detail panels, and the log viewer.
---



## Run list

The run list is the default page when entering an organization (`/orgs/:customerId/runs`).

### Columns

Each run is displayed in a table row (desktop) or card (mobile) with:

- **Status** -- colored dot, or a spinner while the run is active, with the status name in a tooltip (green = success, red = failed/error/timed out, amber = running/cancelling, yellow = queued/pending/held, gray = cancelled/skipped)
- **Source** -- the source that delivered the event, with an icon for its kind. Hover to see the source kind and routing key
- **Repository** -- the repository the run belongs to (e.g. `owner/repo`)
- **Workflow** -- the workflow name from your `.kici/workflows/` directory, preceded by an icon for the trigger event. The first line of the commit message shows beneath it. A run that spans several workflows (the shared fixture run a `kici` older than 0.21.0 starts) shows its first workflow and a `+N` badge; hover the badge to see every workflow
- **Event** -- the trigger event type (push, pull request, tag, dispatch, etc.)
- **Branch** -- the git ref that triggered the run
- **Commit** -- the first 7 characters of the commit SHA, linked to the commit page on the run's repository host: GitHub, a GitHub Enterprise Server, GitLab or Bitbucket. A run whose host is not known shows the SHA as plain text
- **Duration** -- how long the run took (e.g. "2m 30s")
- **Time** -- relative timestamp (e.g. "5 minutes ago")

### Row actions

Each row carries the same re-run / cancel actions as the run detail page, so you can retry a run without opening it first. They appear on the desktop table, the mobile card, and the commit-grouped view:

- **Re-run** -- shown on terminal-state runs (success, failed, cancelled, error, timed out) that carry a trigger event or are themselves a re-run. Opens the same confirmation dialog before re-running on the same commit, then navigates to the new run.
- **Cancel** -- shown on pending, running, cancelling, or queued runs. To stop a held run, reject its hold in the [approval queue](./contexts-and-secrets.md#approval-queue). For a running run it sends a graceful cancel; for an already-cancelling run a **Force cancel** action appears to kill it immediately without cleanup.

Activating a row action never navigates to the run — it runs in place and (for re-run) opens the confirmation dialog.

### Filters

Dropdown filters appear above the table:

- **Status** -- filter by any status present in the org's runs (for example success, failed, running, or cancelled)
- **Workflow** -- filter by workflow name. A run that spans several workflows matches any of them. An archived run matches its first workflow only
- **Branch** -- filter by git branch
- **Repository** -- filter by repository

A "More filters" button reveals additional filters:

- **Trigger type** -- filter by push, pull_request, tag, dispatch, etc.
- **Source** -- filter by the source that delivered the event. Options are the org's routing keys, labelled with the source kind so two GitHub sources backing repositories with the same path stay distinguishable.

Filters persist in URL query parameters (e.g. `/runs?status=failed&branch=main`), making filtered views shareable and bookmark-friendly. A "Clear filters" button appears when any filter is active.

### Sorting

Click the **Status**, **Workflow**, **Duration**, or **Time** column header to sort the table by that column. Clicking the same header toggles between ascending and descending order. The current sort is reflected in the URL (e.g. `?sort=workflowName&dir=desc`), so sorted views are shareable.

Sorting is server-side -- the API returns results in the requested order.

### Column visibility

A columns icon button (labeled "Toggle columns") next to the filter bar opens a menu of toggleable columns. Uncheck a column to hide it from the table. Column visibility preferences are saved per organization in `localStorage`.

### Commit grouped view

A "Group by commit" toggle switch groups runs by their commit SHA. When enabled, runs sharing the same commit are collapsed under a group header showing the commit SHA (first 7 characters), commit message, and aggregate status dots. This is useful for seeing all workflow runs triggered by a single push.

### Compile indicator

Runs where the lock file was recompiled during execution show a hammer icon next to the workflow name. Hover over the icon to see the tooltip "Lock file recompiled".

### Pagination

The run list shows 20 runs per page with **Newer** / **Older** controls. A footer displays an approximate total count (e.g. "~237 runs"). Paging is cursor-based (next/previous), so there is no jump-to-page-N control; changing a filter or sort returns you to the first page.

### Empty states

- **No runs, no orchestrator registered** -- "No orchestrator connected" with guidance to connect an orchestrator and a "Connect an orchestrator" button linking to the getting-started page.
- **No runs, orchestrator registered, webhooks arriving but nothing matched** -- "Webhooks are arriving but not matching". This strip appears when an orchestrator is connected and webhook deliveries arrived in the last hour but none produced a run -- the classic "almost there, but a trigger is misconfigured" moment. It shows how many webhooks were received and how many matched a trigger, a `kici preview push` hint to test your triggers locally, and (for members with the event-log read permission) a **View event log** link to inspect the individual deliveries. When the orchestrator can't be reached the copy degrades to "N webhooks received but none produced a run" without claiming a match count. Deliveries the relay rejected outright -- an unknown source or a rate/size cap -- are surfaced too, both in the strip's rejected count and as **Unknown source** / **Rejected (cap)** rows in the event log.
- **No runs, orchestrator registered, nothing arriving yet** -- "No runs yet" with guidance to push code to trigger a workflow run.
- **No filter matches** -- "No matching runs" with guidance to adjust filters.












## Run detail

Click any run in the list to open its detail page (`/orgs/:customerId/runs/:runId`).

### Layout

The page uses a responsive multi-panel layout that adapts to screen width:

- **Wide desktop (>= 1200px)** -- three-panel layout with a resizable job tree (left), content area (center), and metadata sidebar (right). Two draggable dividers between the panels let you resize them. Panel sizes persist to `localStorage`.
- **Medium desktop (< 1200px)** -- two-panel layout with the job tree and content area. Metadata is accessible via a "Show metadata" drawer button.
- **Mobile (< 768px)** -- stacked layout with the job tree at the top and content below. Metadata is available as a tab alongside Logs, Payload, Timeline, Graph, Summary, Artifacts, and Attestations.

### Run header

A summary bar above the two panels shows:

- **Breadcrumbs** -- Runs > github > owner/repo > commit SHA > #runId > workflow name. The provider, repository, commit, and workflow segments filter the run list by that value, and `#runId` links to the run itself. A run that spans several workflows shows its first workflow with a `+N` suffix. A run from a local machine has no provider segment, and its repository segment is plain text
- **Status badge** -- the current run status
- **Trigger icon** -- visual indicator of the event type
- **Branch** -- the git ref with a branch icon
- **Commit SHA** -- linked to the provider's commit page
- **Duration** -- total run time
- **Timestamp** -- relative time since the run started (hover for absolute time)
- **Re-run button** -- available for terminal-state runs (success, failed, cancelled, error, timed out) that carry a trigger event or are themselves a re-run. Opens a confirmation dialog before re-running on the same commit. After confirmation, navigates to the new run. If the orchestrator does not confirm the start in time, the dialog says so. The run can still start, so check the run list before you re-run again. If you re-run again within 30 minutes, the dashboard opens the run that your first request started and shows "This re-run was already started". No second run starts.
- **Cancel button** -- available for pending, running, cancelling, or queued runs. To stop a held run, reject its hold in the [approval queue](./contexts-and-secrets.md#approval-queue). For running runs, sends a graceful cancel; for already-cancelling runs, a "Force cancel" button appears to immediately kill without cleanup.
- **Lineage badge** -- if the run is a re-run, a badge shows the parent/child relationship with a link to the original run. An original run that has re-runs shows a badge for them, with a menu that links to every re-run.

### Job tree

The left panel shows a tree of jobs and their steps:

- Each job shows a **status dot**, **name**, and **duration** (live timer while running)
- Click a job row to select the job and view its combined logs (all steps merged with sticky headers)
- Click the expand chevron on a job to expand/collapse its steps
- Each step shows a **status dot**, **name**, and **duration**
- Click a step to select it and view its individual logs

**Status dot colours** -- green = success; red = failed, timed out, or unroutable (the job's `runsOn` matched no agent, so it never ran — a fleet or label misconfiguration to fix, deliberately not shown in the gray "nothing happened" family); amber = running or cancelling; orange = recovering (the job's agent disconnected and the job is waiting for it to reconnect before its recovery deadline); yellow = queued, pending, or held; gray = cancelled, skipped, or drift dropped (the executing agent re-evaluated the workflow and no longer produced this job, so it never ran). Hover a dot for the status name.

**Job-level selection** -- clicking a job row selects it and shows combined logs from all of its steps, with sticky step headers separating each step's output. This provides a unified view of the entire job's execution without needing to click through steps individually.

**Matrix jobs** are grouped under a parent node. For example, a matrix with 3 Node.js versions appears as "Test (3 variants)" with expandable sub-entries like "Test (node:18)", "Test (node:20)", "Test (node:22)".

**Hook steps** -- lifecycle hook steps (e.g. `onCancel`, `cleanup`, `onSuccess`) are displayed with a distinct badge to differentiate them from regular steps.


**Landing selection** -- when you open a run from a link that names no job or step, the dashboard selects one:

- When a job failed at a step, the dashboard selects that failed step. When several jobs failed, it uses the latest failed job.
- When the failed job is an invoke gate, the failed step is in the summoned run. The dashboard waits until the summoned run loads, then selects that step. If the summoned run does not load, the dashboard uses the next rule.
- Otherwise the dashboard selects the latest job. It skips setup jobs when the run has other jobs.

The dashboard selects once each time you open the run. A run that has no jobs yet selects its first job when that job appears. A link to a job or a step keeps that selection. Status updates during a live run do not move your selection.

**URL sync** -- selecting a job updates the URL to `/runs/:runId/jobs/:jobId`, and selecting a step updates it to `/runs/:runId/jobs/:jobId/steps/:stepIndex`, making selections bookmarkable and shareable.

### Keyboard navigation

The job tree supports keyboard navigation:

- **Arrow Up/Down** -- move focus through tree items
- **Arrow Right/Left** -- expand or collapse the focused job or matrix group
- **Enter** -- select a job (show combined logs), select a step (show step logs), or expand/collapse a matrix group
- **Escape** -- deselect the current selection and navigate to the first job

### Tabs

The content area has the following tabs:

- **Logs** (default) -- shows log output for the selected job or step
- **Payload** -- webhook payload viewer showing the raw event payload that triggered the run. This tab appears only for runs triggered by a webhook event (and re-runs of those, which copy the original payload); runs started by a schedule, manual schedule, lifecycle event, or another run carry no payload, so the tab is hidden for them
- **Timeline** -- CSS Gantt chart showing the execution timeline of all jobs, with percentage-based bars and striped animation for running jobs. A **Provisioning** milestones section between the dispatch and execution phases plots scaler lifecycle events for the run — including a **Provisioning failed** marker when the scaler could not bring an agent up
- **Graph** -- dependency graph (DAG) view of the run's jobs: each job is a node, and arrows point from a job to the jobs that depend on it. Matrix jobs appear as one node per variant. Each node shows the job name, status, and duration; a job's left accent border and the status line are colored by run state (running nodes pulse, failed nodes are red, skipped nodes are dimmed). Click a node to open that job's details (the same selection the Timeline and right panel use); hover a node to highlight what it depends on and what depends on it. Dependency edges flagged to run even when the upstream failed are drawn as dashed orange arrows. The Timeline tab remains the place to see durations and overlap on a time axis
- **Summary** -- contextual overview scoped to the current selection (run-level trigger/repo/timing info, or job-level execution context with environment variables, runtime info, and sandbox details)
- **Artifacts** -- named, durable build outputs the run uploaded via `ctx.artifacts.upload`, one row per artifact with the producing job, size, content hash, and creation time. Use **Download** on any row to fetch it directly from storage (the link points straight at the stored object, so the bytes never pass through the control plane). Artifacts expire after the orchestrator's configured retention, after which they no longer appear here. See [Artifacts](../sdk/artifacts.md) for the SDK API that produces them.
- **Attestations** -- build-provenance attestations produced by the run's steps (via `ctx.attestProvenance`), one row per attested artifact with a **verified** badge and a bundle download. See [Build provenance and attestations](../provenance.md#viewing-attestations-in-the-dashboard) for what the badge checks and how to verify a bundle against a specific file.

Metadata is a tab only on mobile. On medium desktop (< 1200px) it opens in a drawer from a "Show metadata" button, and on wide desktop (>= 1200px) it has its own sidebar panel.

### Metadata

The metadata panel shows detailed information organized into sections:

- **Run metadata** -- run ID, status, trigger event, branch, commit SHA (linked to provider), workflow name (linked to source file on provider), duration, and timestamps. The **Triggered by** line carries an **agent badge** (with the agent's label) when the run was triggered through an agent credential — an agent PAT or an agent org key — so an agent-driven run is obvious from its detail page. A cancelled run shows a separate **Cancelled by** line, with the same badge when an agent credential cancelled it
- **Job metadata** -- job name, status, agent ID, matrix values (if present), duration. A skipped job also shows its **Skip reason**, for example `rule 'push to main' returned false` or `upstream_unmet: build (failed)`
- **Step metadata** -- step name, status, start and end times, duration, exit code, and error
- **Trust context** (any run that carries a trust tier, including cron and event-triggered runs) -- shows the contributor when the run has one, the trust tier (trusted, known, or unknown), and the lock file (head or base branch)

A run whose recorded tier is anything other than `trusted` also shows a **Reduced privilege** banner at the top of the page. It names each reduction the orchestrator applied. Install and registry secrets were withheld, container-registry credentials were withheld, and the build cache was isolated to that run. Without those credentials, a private base image fails to pull. A run that read the base branch's definitions gets an extra line, saying workflow changes on the ref did not take effect. Without the banner the difference is invisible: the build fails on a missing private dependency with nothing on the page explaining why.

Provider-specific links (e.g., GitHub commit URL, branch URL, PR link, workflow source file link) are automatically generated based on the repository context. A run from a GitHub Enterprise Server source links to that server, not to github.com. The workflow name in the metadata panel is a clickable link to the `.kici/workflows/<name>.ts` source file on the provider (e.g. GitHub blob view).

### WebSocket connection indicator

A small indicator in the sidebar footer shows the status of the live-updates
connection -- the real-time stream that pushes run, step, and log changes to the
page as they happen. It has three states:

- **Green dot** -- connected; the dashboard is receiving live updates.
- **Amber dot (pulsing)** -- reconnecting; the connection dropped and is being
  retried automatically.
- **Red dot (pulsing)** -- disconnected; live updates are paused.

Hovering (or focusing) the indicator opens a short explanation. It covers what live
updates are, the impact while they are paused (run views fall back to refreshing
every ~20 seconds instead of updating live), and the auto-retry status. When the
connection is not active, the popover also offers a **Retry now** control that
forces an immediate reconnection instead of waiting for the next automatic retry.

## Log viewer

The log viewer renders step output with full terminal color support.

### Failed steps carry their error in the log

When a step fails, the error that stopped it is written into that step's own log
as its last entry, prefixed `[kici] Step '<name>' failed:`. You do not have to
re-run the job to find out why it went red.

This matters most for a step that shells out: a subprocess wrapper usually folds
the command's captured error output into the error it throws, so the failing
command's own message travels with it. A very large error message is trimmed in
the log — the entry says how much was dropped, and the step's recorded error
keeps the full text.

### stdout and stderr are recorded separately

Every stored log entry records which stream it came from — standard output or
standard error. A diagnostic can therefore be told apart from ordinary progress output
when you read the raw log records, for example the log a `kici run --local` run
prints. The viewer itself shows both streams inline, in the order they were
produced. Entries from an agent that does not report a stream are recorded as
standard output.

### ANSI color rendering

Log lines containing ANSI escape codes are rendered with color. Supported sequences include:

- Standard 16 colors (red, green, blue, etc.) and bright variants
- 256-color palette
- Truecolor (24-bit RGB)
- Bold, faint, italic, underline, and inverse text

Colors use CSS classes with a dark background (similar to a terminal), regardless of the dashboard's light/dark theme setting.

### Timestamps

A clock icon button next to the search bar toggles per-line timestamps in the log viewer. When enabled, each log line shows the timestamp in the gutter alongside the line number. The timestamp format respects the UTC/local time preference. The setting persists to `localStorage`.

### Search

A search bar at the top of the log viewer provides:

- **Debounced search** -- type a query and matches are highlighted after 300ms
- **Match count** -- shows "N of M" with the current and total match count
- **Navigation** -- up/down arrows to jump between matches (also Enter/Shift+Enter)
- **Clear** -- press Escape or click the X button to clear the search
- **Wraparound** -- navigation wraps from the last match back to the first

### Permalink

Click any line number in the gutter to:

1. Highlight that line with a blue tint
2. Update the URL hash to `#L42` (for line 42)

Sharing the URL scrolls the recipient directly to the highlighted line.

### Copy to clipboard

Hover over any line to reveal a copy button on the right. Clicking it copies the line's **plain text** (ANSI escape codes are stripped) to the clipboard. A "Copied!" tooltip confirms the action.

### Live log streaming

When viewing a running job, logs appear in real time as the agent executes steps. The dashboard maintains a WebSocket connection and subscribes to log updates for the currently selected step.

**Auto-scroll** -- new lines automatically scroll into view as they arrive. If you scroll up to review earlier output, auto-scroll pauses and a **"Jump to bottom"** button appears. Clicking it resumes auto-scroll.

**Streaming indicator** -- a pulsing "Streaming" badge appears next to the Logs tab header while a step is actively running.

**Completion banner** -- when a step finishes, a banner appears at the bottom of the log viewer showing the final status (success or failed) and total line count.

**Status updates** -- the run list and run detail pages update live as jobs and steps change state. You do not need to refresh the page to see a run complete.

**Known limitations**:

- Live streaming requires an active WebSocket connection. Some corporate proxies may block WebSocket upgrades.
- If the WS connection drops, the dashboard reconnects automatically and refetches the data you are currently viewing to catch up on missed updates.
- Log lines received during streaming are held in memory. For very long-running steps with massive output, the REST endpoint is the authoritative source for complete logs.

### Provisioning logs

Above the step logs, a collapsible **Provisioning logs** section shows the orchestrator-side lifecycle of the agent that ran the job — the scaler lifecycle events emitted while bringing an agent up. It starts expanded while provisioning is in progress (no step logs yet) and collapses once steps begin producing output.

When the scaler **fails** to provision an agent (for example a missing binary, an unpullable container image, or a microVM that fails to boot), the failure appears here along with a bounded tail of the agent process's own stdout/stderr captured by the scaler. This is the surface to check for a run that fails with no step logs at all — the agent never started, so the cause lives in the provisioning lifecycle rather than in any step's output.

### Performance

The log viewer uses virtualized scrolling to handle large outputs. Only the visible lines plus a small buffer are rendered in the DOM, keeping performance smooth even for logs with 10,000+ lines.

## Run retention

Your plan sets a **run retention window** — how far back the dashboard serves run history. The window applies to the run list and to individual runs alike. Once a run is older than the window, opening its link, reading its jobs, step logs, payload, timeline, artifacts, or attestations, and rerunning it all stop working.

Opening a link to a run that has aged out shows an **Outside your retention window** page naming your organization's window, rather than "Run not found". The run existed; it is past what the plan covers. A run that never existed (or belongs to another organization) still shows the ordinary not-found page.

A few consequences worth knowing:

- **Bookmarked run links expire.** A link you saved months ago stops resolving once the run leaves the window. Export or copy anything you need to keep — the run detail page's data is not archived on your behalf.
- **Rerunning an aged-out run is refused.** Trigger a fresh run from the current commit instead.
- **Support sessions read the same window.** A KiCI operator helping with a ticket sees exactly what you see; there is no operator override for retention.
- **Raising your plan's retention does not always bring old runs back.** A run already marked as aged out under the previous, shorter window stays hidden. Runs that had aged past the old window but had not yet been marked come back once the change takes effect.

Retention is a plan limit; see your organization's billing settings for the window your current plan provides.
