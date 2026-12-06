Fine-tune the development decisions that need your judgment, from UI designs to API changes and schemas. The agent handles implementation, checks, and landing.

![How Coding Studio works: state goals and boundaries, review auto-picked visual Previews, then let the agent build and land in isolation](screenshots/workflow-overview-en.webp)

## What it helps you do

Use Coding for websites, backends, scripts, database maintenance, prompts, bug fixes, and other project changes.

These examples come from WildCrane’s own development tasks. The images show the relevant parts of their reviews.

### UI and interaction changes

Review rendered desktop and mobile layouts and refine the interaction and copy before implementation.

```text
Add a Dashboards shortcut to the desktop sidebar and mobile More menu. Show the list of published dashboards and open the selected dashboard in a new tab. Hide the shortcut when none are published.
```

![UI design Preview showing the expanded Dashboards menu and two published dashboards](screenshots/dashboard-design-en.webp)

### API contracts and database schemas

Confirm request parameters, response shapes, backward compatibility, and index changes before writing business logic or migrations.

```text
In the archive’s Delivered tab, show when each task actually ended and sort by that time. Later cost or metadata updates shouldn’t move tasks around. Keep the API’s default sort order for existing callers.
```

![API design and Schema Previews showing closed_desc, closed_at, and two partial indexes](screenshots/archive-contract-en.webp)

### Bug investigation and root-cause fixes

Review the steps to reproduce the bug, the runtime evidence, and the likely cause before deciding whether to fix it.

```text
I answered a question during implementation. The task saved the updated work, then showed as stopped, and Resume failed. Find what stopped it. Resuming should keep the saved work, and tasks I explicitly cancelled should stay cancelled.
```

### Prompts, rules, and technical decisions

Beyond feature code, use it to review prompt diffs, library comparisons, email templates, and competitor research before committing to a direction.

```text
Move the prompts scattered across TypeScript into Markdown and reuse existing guides for shared flows. Preserve the first-turn constraints and critical emphasis when removing duplicate instructions.
```

![Prompts Preview showing the draft revision instruction moved intact into Markdown](screenshots/prompt-diff-en.webp)

## Things to keep in mind

- **Set compatibility boundaries.** Name the behaviors existing callers rely on and the fields the agent can remove. This avoids both accidental breakage and unnecessary compatibility code.
- **Simplify during review.** Use the review chat to cut redundant states or controls and point to an existing page or component to reuse.
- **Put lasting conventions in Configuration.** Save team coding standards, test policies, and UI language preferences there so they carry across tasks.
- **Split unrelated changes.** Keep each Preview focused and reduce merge conflicts at landing.

## FAQ

### How is this different from a chat-based coding agent?

You can **review the rendered result before the agent writes code**. The UI design Preview focuses on the part you’re changing, like a frame in Figma. You can see it and refine it in the review chat without starting a dev server.

API contracts, schemas, technical choices, and bug investigations can each have a dedicated Preview.

### Will it touch my uncommitted local changes? Does it work without Git?

Project files stay untouched during review. For an isolated Git delivery, Coding creates a task branch and worktree from an existing commit, keeping your uncommitted changes in your original checkout. In-place Git deliveries, including repositories awaiting their first commit, use the target checkout.

Projects without Git run in a separate copy. Coding backs up original files before overwriting or deleting them during landing. Once the task has landed and its archive is confirmed, Coding cleans up the temporary workspace and, for an isolated Git delivery, the task branch.

### Does every task require a review? What about small fixes?

Coding automatically picks Previews based on what you want to change and which decisions need your judgment. A small change can go straight to implementation when it needs no sign-off.

### What languages and projects are supported? Will it deploy or publish automatically?

Coding works with any language or framework and follows your project’s existing rules, builds, and tests. You decide when to deploy, publish a package, or make changes in production.
