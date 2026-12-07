// wildcrane-runner 0.6.152 — built by runner/scripts/build.mjs. Do not edit.
import { createRequire as __ai4kanbanRequire } from 'node:module'
const require = __ai4kanbanRequire(import.meta.url)

// src/external-cache.ts
import { execFile } from "node:child_process";
import path3 from "node:path";
import { promisify } from "node:util";

// ../cli/src/lib/agent/cache-env.ts
var cacheKeys = ["WILDCRANE_GUIDES_DIR", "WILDCRANE_DOCS_DIR", "WILDCRANE_STUDIO_DIR", "WILDCRANE_STUDIO_RULES_DIR"];
function cacheEnv(paths) {
  return Object.fromEntries(cacheKeys.map((key) => [key, paths[key]]));
}

// ../cli/src/lib/agent/spawnable.ts
import fs from "node:fs";
import path from "node:path";
var META = /([()\][%!^"`<>&|;, *?])/g;
function cmdArg(arg) {
  const quoted = `"${arg.replace(/\r?\n|\r/g, " ").replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  return quoted.replace(META, "^$1").replace(META, "^$1");
}
function cmdLine(file, args) {
  return `"${[file.replace(META, "^$1"), ...args.map(cmdArg)].join(" ")}"`;
}
function shimTarget(text, file) {
  const dir = path.win32.dirname(file);
  const found = /"%(?:~dp0|dp0%)\\?([^"%]+)"\s+%\*/i.exec(text);
  if (!found || !/\\node\.exe"/i.test(text)) return null;
  const script = path.win32.resolve(dir, found[1].replace(/\//g, "\\"));
  const local = path.win32.join(dir, "node.exe");
  const nodePath = /SET "NODE_PATH=([^"]*)"/i.exec(text)?.[1];
  return { script, node: fs.existsSync(local) ? local : "node", env: nodePath ? { NODE_PATH: nodePath } : {} };
}
function onWindowsPath(name, env) {
  const exts = (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  for (const dir of (env[key] ?? "").split(";").filter(Boolean)) {
    for (const ext of exts) {
      const file = path.win32.join(dir, `${name}${ext.toLowerCase()}`);
      if (fs.existsSync(file)) return file;
    }
  }
  return void 0;
}
function spawnable(command, args, options = {}, platform = process.platform) {
  if (platform !== "win32") return { command, args, options };
  const env = options.env ?? process.env;
  const file = path.extname(command) || /[\\/]/.test(command) ? command : onWindowsPath(command, env) ?? command;
  const ext = path.extname(file).toLowerCase();
  const hidden = { ...options, windowsHide: true, shell: false };
  if (ext !== ".cmd" && ext !== ".bat") return { command: file, args, options: hidden };
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
  }
  const shim = shimTarget(text, file);
  if (shim) {
    return { command: shim.node, args: [shim.script, ...args], options: { ...hidden, env: { ...env, ...shim.env } } };
  }
  return {
    command: env.ComSpec || process.env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", cmdLine(file, args)],
    options: { ...hidden, windowsVerbatimArguments: true }
  };
}

// ../cli/src/lib/machine/runner.ts
import os from "node:os";
import path2 from "node:path";
var runnerHome = () => process.env.WILDCRANE_HOME || path2.join(os.homedir(), ".wildcrane");

// src/external-cache.ts
var run = promisify(execFile);
async function externalCacheEnv(cwd) {
  const paths = cacheEnv({});
  try {
    const env = { ...process.env, AI4KANBAN_RUNNER_RECEIPT: "1" };
    for (const key of [
      "CLAUDE_CODE_SESSION_ID",
      "CODEX_THREAD_ID",
      "CURSOR_CONVERSATION_ID",
      "KIMI_SESSION_ID",
      "WILDCRANE_DISCUSSION",
      "KANBAN_GOALS",
      "AI4KANBAN_CONTEXT_HISTORY_FILE"
    ]) delete env[key];
    const akb = path3.resolve(runnerHome(), "bin", "cli", process.platform === "win32" ? "akb.cmd" : "akb");
    const start = spawnable(akb, ["goal", "context"], { cwd, env });
    const { stdout } = await run(start.command, start.args, { ...start.options, timeout: 3e3, killSignal: "SIGKILL" });
    const result = JSON.parse(stdout);
    if (result?.ok === true) {
      for (const key of cacheKeys) {
        const value = result.env?.[key];
        if (typeof value === "string" && path3.isAbsolute(value)) paths[key] = value;
      }
    }
  } catch {
  }
  return paths;
}
export {
  externalCacheEnv
};
