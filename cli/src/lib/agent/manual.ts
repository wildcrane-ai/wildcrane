// The parts of `akb help` no flag can carry.
//
// What every command takes is declared on the command (lib/cli/agent.ts, lib/cli/board.ts)
// and the help is what that declaration says — there is no second copy of it here. What is
// left is the guidance a table of options cannot hold: when to print a flow instead of
// starting a run.
//
// Each block is attached to the command it is about, never to the root — `akb help` is
// Commander's own list and stays that short.

export const PRINT_FLOW_HELP = `
Print it, or run it
  --print     print the workflow, context, and any manual closing steps for this session.
  (no flag)   start a separate session with its own context.

  Inside a task session, board actions print their flows. Prepare requested Previews there.
`
