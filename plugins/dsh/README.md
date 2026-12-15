# WildCrane for dsh

Shape goals with dsh in your own chat and start them as WildCrane tasks, run on this computer.

- **Needs**: dsh, [pnpm](https://pnpm.io/installation) 10.5 or later, and Node 24 or later. macOS and Linux.
- **`discuss-goal`** helps you shape new work with dsh. On the web, review saved goals, change
  their Studio, discard them, or select **Start**.
- **`task`** lets you discuss, refine, revise, resolve questions, implement, or land an existing task.
- **Ask dsh**: for your projects, recent discussions and agent connections.

## Install

```sh
dsh plugin --profile web add -w wildcrane-dsh
```

Then restart `dsh web`.

## Update

When dsh announces an update, run:

```sh
dsh plugin --profile web add -w wildcrane-dsh@latest
```

Then restart `dsh web`.

## Settings

Run `/wildcrane` in a dsh chat to open WildCrane settings in your browser: sign in, project
folders and AI tools.
