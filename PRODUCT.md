# NVCode

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Developers working in a desktop IDE. The user requested a professional interface and confirmed that all current functionality must be preserved.

## Product Purpose

Edit local projects with Monaco, browse files, run a terminal, and work with an integrated AI assistant.

## Operating Context

Electron desktop application with a Vite renderer. The interface is in Spanish. A single custom workbench header replaces the native Windows title and menu rows while retaining window movement, resizing, window controls, commands and shortcuts.

## Capabilities and Constraints

Existing features include file tabs, search, extensions, themes, integrated terminal, one AI agent with conversations and history, and live preview. Keep existing IPC, keyboard shortcuts, resizing, file operations, and theme selection. The editor must retain clear code contrast. Do not invent project state, connectivity, diagnostics, or performance data.

Agent edits are applied directly to project files and synchronized with open editors. Native function calls are supported for Ollama, DeepSeek, and Groq; complete, unambiguous file responses from text-only models pass through the same tracked editing tools. Source code examples inside file contents are never executed as tool calls. Existing files must be read before editing, and read failures must never be treated as empty projects.

Agent generation uses file editing tools rather than cursor or selection actions. Required arguments are validated before creating a checkpoint or running a mutation. Local Ollama exchanges preserve native assistant calls and tool results with an explicit context budget. Complete HTML with an optional closing html tag and valid single-file unified patches can be recovered from model text; truncated content and malformed patches are rejected. File edit results report observed changes, and explicit HTML image/design requests are checked against changes in image references and styles or layout before a completion is accepted.

For local models, editing schemas focus on exact search/replace and full-file writes. Existing file content is supplied through a native read tool exchange, and the active request remains explicit in the system context. HTML tools reject mutations that increase duplicate document roots, heads or bodies; repeated existing CSS or image references do not count as new visual work.

Each project has durable conversations and binary checkpoints in the application data directory. Restoring a turn restores that turn and later pending changes while retaining the messages; conflicting later user edits block restoration. Creating files is exclusive and never replaces existing content. Command execution reports actual completion, and development servers require a successful local socket connection before being reported ready.

Read, create, modify, delete and move operations execute against the selected project. Folder moves retarget all open descendant models; folder deletion closes their tabs. Checkpoints preserve inactive unsaved editor contents as well as disk files. Move destinations are checked before saving dirty source buffers. Stopping the agent cancels pending confirmation cards so workspace changes can finish. Native cloud conversations retain original tool-call identifiers and their paired results, including reasoning metadata required by their provider.

Agent turns persist a plan and revision-bound verification results alongside their messages. The model can update work steps, but only real successful command results can complete verification steps. Node projects use their declared finite typecheck, test and build scripts; JavaScript without scripts can receive a syntax check. Missing dependencies, unsupported checks and declined command confirmation remain explicitly unverified. Failed checks return their output to the model with at most two repair attempts; repeated tool failures also stop. Stop and project switching cancel active verification subprocesses, and verification commands have checkpoints before execution. Passing checks do not establish visual or semantic quality.

## Brand Commitments

The product name is NVCode. The user requested a professional crystalline/glass appearance, delegated visual choices, and selected implementation directly in the interface. The supplied two-planet blue eclipse image is the official identity, preserved without redrawing. Startup renders independent source-derived bodies, two rims, atmosphere and junction, with a synchronized reflection. Its authored five-second lighting sequence starts off and finishes illuminated alongside real initialization. Once both presentation and essential readiness are satisfied, the same composited canvas travels into the toolbar over one second and becomes static.

## Evidence on Hand

The working Electron/Vite application, README.md, renderer components, and theme implementation. No customer evidence or commercial claims were supplied.
