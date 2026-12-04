// Approval policy for delegated jobs. agy (in ACP "default" mode) asks the client before
// every shell command and before edits it considers risky; the broker answers with this
// policy and escalates the rest to Claude. Like any command-line policy it is a net, not a
// wall: what hides in $(…) or in variables cannot be seen, so such lines are never
// auto-approved. Read-only mode is for reviews.
//
//   action   | commands (default)       | all                 | read-only
//   ---------+--------------------------+---------------------+-------------
//   read     | allow                    | allow               | allow
//   edit in  | allow                    | ask                 | deny
//   edit out | deny                     | deny                | deny
//   ro cmd   | allow                    | ask                 | allow
//   cmd      | ask                      | ask                 | deny
//   push…    | deny                     | deny                | deny
//
// Every decision is one-off: the broker never picks an "allow always" option, which
// would write a rule into agy's own settings.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const APPROVE_MODES = ["commands", "all", "read-only"];

// --- Shell parsing ----------------------------------------------------------------------

// Splits one shell line into simple commands. Each command is { argv, redirects }.
// `opaque` is set when part of the line cannot be seen ($(…), backticks, <(…)).
export function parseShell(line) {
  const commands = [];
  let argv = [];
  let redirects = [];
  let word = null; // null = no word in progress
  let opaque = false;
  let pendingRedirect = null; // operator waiting for its target word
  const heredocs = [];
  const text = String(line ?? "");

  const endWord = () => {
    if (word === null) {
      return;
    }
    if (pendingRedirect) {
      if (pendingRedirect.startsWith("<<")) {
        heredocs.push({ delimiter: word, stripTabs: pendingRedirect === "<<-" });
      } else {
        redirects.push({ op: pendingRedirect, target: word });
      }
      pendingRedirect = null;
    } else {
      argv.push(word);
    }
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (argv.length || redirects.length) {
      commands.push({ argv, redirects });
    }
    argv = [];
    redirects = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      if (text[i + 1] === "\n") {
        i += 1;
        continue;
      }
      word = (word ?? "") + text[i + 1];
      i += 1;
      continue;
    }
    if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      const stop = end === -1 ? text.length : end;
      word = (word ?? "") + text.slice(i + 1, stop);
      i = stop;
      continue;
    }
    if (ch === "\"") {
      let j = i + 1;
      let value = "";
      while (j < text.length && text[j] !== "\"") {
        if (text[j] === "\\" && j + 1 < text.length && "\"\\$`".includes(text[j + 1])) {
          value += text[j + 1];
          j += 2;
          continue;
        }
        if (text[j] === "`" || (text[j] === "$" && text[j + 1] === "(")) {
          opaque = true;
        }
        value += text[j];
        j += 1;
      }
      word = (word ?? "") + value;
      i = j;
      continue;
    }
    if (ch === "`" || (ch === "$" && text[i + 1] === "(") || ((ch === "<" || ch === ">") && text[i + 1] === "(")) {
      opaque = true;
    }
    if (ch === " " || ch === "\t") {
      endWord();
      continue;
    }
    if (ch === "\n") {
      endCommand();
      // Skip heredoc bodies: they are data, not commands.
      while (heredocs.length) {
        const { delimiter, stripTabs } = heredocs.shift();
        let next = text.indexOf("\n", i + 1);
        while (true) {
          const lineEnd = next === -1 ? text.length : next;
          let body = text.slice(i + 1, lineEnd);
          if (stripTabs) {
            body = body.replace(/^\t+/, "");
          }
          i = lineEnd;
          if (body === delimiter || next === -1) {
            break;
          }
          next = text.indexOf("\n", i + 1);
        }
      }
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "(" || ch === ")") {
      endCommand();
      continue;
    }
    if (ch === "&") {
      if (text[i + 1] === ">") {
        endWord();
        pendingRedirect = text[i + 2] === ">" ? "&>>" : "&>";
        i += pendingRedirect.length - 1;
        continue;
      }
      endCommand();
      continue;
    }
    if (ch === ">" || ch === "<") {
      // A file-descriptor number right before the operator belongs to it (2>err).
      if (word !== null && /^\d+$/.test(word)) {
        word = null;
      } else {
        endWord();
      }
      let op = ch;
      while (text[i + 1] === ">" || text[i + 1] === "<" || text[i + 1] === "|") {
        op += text[i + 1];
        i += 1;
      }
      if (text[i + 1] === "&") {
        // >&2, 2>&1, <&0: duplication, not a file.
        i += 1;
        while (i + 1 < text.length && /[\d-]/.test(text[i + 1])) {
          i += 1;
        }
        continue;
      }
      if (op === "<<" && text[i + 1] === "-") {
        op = "<<-";
        i += 1;
      }
      if (op === "<<<") {
        op = "<"; // here-string: its word is data
      }
      pendingRedirect = op;
      continue;
    }
    word = (word ?? "") + ch;
  }
  endCommand();
  return { commands, opaque };
}

const WRAPPERS = new Set(["env", "command", "builtin", "nohup", "time", "nice", "timeout", "stdbuf", "exec"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

// Strips assignments and harmless wrappers (env, timeout 10, nice…), and enters
// `bash -c '…'`. Returns a list of { argv, redirects } plus whether anything was opaque.
export function simpleCommands(line, depth = 0) {
  const parsed = parseShell(line);
  let opaque = parsed.opaque;
  const out = [];
  for (const { argv: raw, redirects } of parsed.commands) {
    let argv = [...raw];
    while (argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0])) {
      argv.shift();
    }
    while (argv.length && WRAPPERS.has(path.basename(argv[0]))) {
      const wrapper = path.basename(argv.shift());
      while (argv.length && (argv[0].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0]))) {
        argv.shift();
      }
      if (wrapper === "timeout" && argv.length && /^\d/.test(argv[0])) {
        argv.shift();
      }
    }
    if (argv.length && ["npx", "bunx"].includes(path.basename(argv[0]))) {
      argv.shift();
      while (argv.length && argv[0].startsWith("-")) {
        argv.shift();
      }
    }
    if (argv.length > 2 && SHELLS.has(path.basename(argv[0]))) {
      const flag = argv.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
      if (flag !== -1 && argv[flag + 1] !== undefined && depth < 3) {
        const inner = simpleCommands(argv[flag + 1], depth + 1);
        opaque = opaque || inner.opaque;
        out.push(...inner.commands);
        if (redirects.length) {
          out.push({ argv: [":"], redirects });
        }
        continue;
      }
    }
    if (argv.length && path.basename(argv[0]) === "eval") {
      opaque = true;
    }
    if (argv.length) {
      argv[0] = path.basename(argv[0]);
    }
    out.push({ argv, redirects });
  }
  return { commands: out, opaque };
}

// --- Classification ---------------------------------------------------------------------

const READ_ONLY = new Set([
  "ls", "cat", "head", "tail", "wc", "pwd", "echo", "printf", "stat", "file", "tree", "du", "df", "which",
  "type", "whereis", "realpath", "readlink", "basename", "dirname", "date", "uname", "whoami", "id",
  "hostname", "diff", "cmp", "comm", "cut", "tr", "nl", "uniq", "column", "fold", "rev", "tac", "sha256sum",
  "sha1sum", "sha512sum", "md5sum", "cksum", "xxd", "od", "hexdump", "strings", "grep", "egrep", "fgrep",
  "rg", "ag", "fd", "fdfind", "jq", "test", "[", "true", "false", ":", "sleep", "seq", "expr", "ps",
  "pgrep", "uptime", "free", "cd", "lsb_release", "sort", "sed", "find", "git"
]);
const GIT_READ = new Set([
  "status", "diff", "log", "show", "rev-parse", "ls-files", "ls-tree", "blame", "describe", "grep",
  "shortlog", "cat-file", "merge-base", "whatchanged", "name-rev", "count-objects", "check-ignore",
  "version", "help", "rev-list", "for-each-ref", "show-ref", "annotate", "range-diff"
]);
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);
const DEPLOYERS = new Set(["wrangler", "vercel", "firebase", "netlify", "fly", "flyctl", "gcloud", "cf", "railway", "heroku"]);
const MAILERS = new Set(["sendmail", "mail", "mailx", "mutt", "msmtp"]);
const SAFE_SINKS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty"]);

function gitSubcommand(argv) {
  for (let i = 1; i < argv.length; i += 1) {
    if (GIT_VALUE_OPTIONS.has(argv[i])) {
      i += 1;
      continue;
    }
    if (!argv[i].startsWith("-")) {
      return { name: argv[i], args: argv.slice(i + 1) };
    }
  }
  return { name: null, args: [] };
}

function gitIsReadOnly(argv) {
  const { name, args } = gitSubcommand(argv);
  if (name === null) {
    return argv.slice(1).every((a) => ["--version", "--help", "-h"].includes(a) || GIT_VALUE_OPTIONS.has(a)) || false;
  }
  if (GIT_READ.has(name)) {
    return !(name === "diff" && args.some((a) => a === "--output" || a.startsWith("--output=")));
  }
  const options = args.filter((a) => a.startsWith("-"));
  const positional = args.filter((a) => !a.startsWith("-"));
  switch (name) {
    case "branch":
      return positional.length === 0 && !options.some((o) => /^(-[dDmMcCuf]|--(delete|move|copy|force|set-upstream|unset-upstream|edit-description))/.test(o));
    case "tag":
      return positional.length === 0 || options.some((o) => o === "-l" || o === "--list");
    case "remote":
      return positional.length === 0 || ["show", "get-url"].includes(positional[0]);
    case "stash":
      return ["list", "show"].includes(positional[0]);
    case "config":
      return options.some((o) => ["--get", "--get-all", "--get-regexp", "--list", "-l"].includes(o));
    case "worktree":
      return positional[0] === "list";
    case "reflog":
      return positional.length === 0 || positional[0] === "show";
    default:
      return false;
  }
}

function underSecrets(token, home) {
  const value = String(token);
  const forms = [`${home}/secrets`, "~/secrets", "$HOME/secrets", "${HOME}/secrets"];
  return forms.some((f) => {
    const at = value.indexOf(f);
    return at !== -1 && (at + f.length === value.length || value[at + f.length] === "/") &&
      (at === 0 || /[\s='"(:]/.test(value[at - 1]));
  });
}

// Why a simple command may never run in a job (or null).
function forbiddenReason(argv, home) {
  const [cmd] = argv;
  const words = argv.slice(1);
  if (cmd === "git" && gitSubcommand(argv).name === "push") {
    return "git push is not done in a delegated job: Claude pushes, with the user's OK.";
  }
  if (["npm", "pnpm", "yarn", "cargo", "gem", "twine"].includes(cmd) && words.some((w) => w === "publish" || w === "upload" || w === "push")) {
    return "Publishing packages is not done in a delegated job: Claude does it, with the user's OK.";
  }
  if (cmd === "gh" && /^(pr (create|merge|close|comment|review|edit)|release (create|upload|delete|edit)|repo (create|delete|edit|rename|archive)|issue (create|comment|close|edit)|gist create|secret|variable)/.test(words.slice(0, 2).join(" "))) {
    return "Changing things on GitHub is not done in a delegated job: Claude does it, with the user's OK.";
  }
  if (DEPLOYERS.has(cmd) && words.some((w) => ["deploy", "publish", "--prod", "promote"].includes(w))) {
    return "Deploying is not done in a delegated job: Claude does it, with the user's OK.";
  }
  if (!READ_ONLY.has(cmd) && (words.slice(0, 3).includes("login") || (cmd === "gcloud" && words[0] === "init"))) {
    return "Logging in is not done in a delegated job: the user does it.";
  }
  if (MAILERS.has(cmd) || (cmd === "gws" && words.includes("gmail") && words.some((w) => w === "+send" || w === "send"))) {
    return "Sending messages is not done in a delegated job: Claude prepares drafts and the user sends them.";
  }
  if (argv.some((a) => underSecrets(a, home))) {
    return "~/secrets is off limits.";
  }
  return null;
}

function writesFile(redirects) {
  return redirects.some(({ op, target }) => op.includes(">") && !SAFE_SINKS.has(target) && !target.startsWith("/dev/fd/"));
}

function isReadOnly({ argv, redirects }) {
  const [cmd] = argv;
  if (writesFile(redirects)) {
    return false;
  }
  if (argv.length === 2 && ["--version", "-V", "--help", "-h", "version"].includes(argv[1])) {
    return true;
  }
  if (!READ_ONLY.has(cmd)) {
    return false;
  }
  const rest = argv.slice(1);
  switch (cmd) {
    case "git":
      return gitIsReadOnly(argv);
    case "sed":
      return !rest.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith("--in-place"));
    case "find":
      return !rest.some((a) => /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/.test(a));
    case "sort":
      return !rest.some((a) => a === "-o" || a.startsWith("--output") || /^-[a-zA-Z]*o/.test(a));
    default:
      return true;
  }
}

// Classifies a whole command line: { kind: "forbidden"|"read-only"|"command", reason }.
export function classifyCommand(line, { home = os.homedir() } = {}) {
  const { commands, opaque } = simpleCommands(line);
  for (const c of commands) {
    const why = forbiddenReason(c.argv, home);
    if (why) {
      return { kind: "forbidden", reason: why };
    }
    const target = c.redirects.find((r) => underSecrets(r.target, home));
    if (target) {
      return { kind: "forbidden", reason: "~/secrets is off limits." };
    }
  }
  if (underSecrets(line, home)) {
    return { kind: "forbidden", reason: "~/secrets is off limits." };
  }
  if (!opaque && commands.length && commands.every(isReadOnly)) {
    return { kind: "read-only", reason: "read-only command" };
  }
  return { kind: "command", reason: opaque ? "the line hides part of itself ($(…), backticks or eval)" : "command that may change things" };
}

// --- Paths ------------------------------------------------------------------------------

// Absolute, normalized, with symlinks resolved as far as the path exists.
export function realPath(p) {
  let head = path.resolve(p);
  const tail = [];
  while (head !== path.dirname(head) && !fs.existsSync(head)) {
    tail.unshift(path.basename(head));
    head = path.dirname(head);
  }
  let real = head;
  try {
    real = fs.realpathSync(head);
  } catch {
    // keep head
  }
  return path.join(real, ...tail);
}

export function isInside(target, root) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

const PATH_KEY = /^(path|absolute_?path|target_?file|file_?path|file|(directory|dir)_?path|dest(ination)?(_?path)?|new_?path|old_?path|source_?path|uri)$/i;

export function toolPaths(toolCall, cwd) {
  const found = [];
  for (const loc of toolCall?.locations ?? []) {
    if (loc?.path) {
      found.push(loc.path);
    }
  }
  const raw = toolCall?.rawInput;
  if (raw && typeof raw === "object") {
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === "string" && value && PATH_KEY.test(key)) {
        found.push(value.replace(/^file:\/\//, ""));
      }
    }
  }
  const home = os.homedir();
  return [...new Set(found)].map((p) => {
    const expanded = p.replace(/^~(?=\/|$)/, home);
    return realPath(path.isAbsolute(expanded) ? expanded : path.join(cwd, expanded));
  });
}

// --- The decision -----------------------------------------------------------------------

const READ_KINDS = new Set(["read", "search", "think"]);
const EDIT_KINDS = new Set(["edit", "delete", "move"]);

// toolCall: the `toolCall` of an ACP session/request_permission. Returns
// { action: "allow"|"deny"|"ask", reason, category }.
export function decide(toolCall, { approve = "commands", roots = [], cwd = process.cwd(), home = os.homedir() } = {}) {
  if (!APPROVE_MODES.includes(approve)) {
    return { action: "deny", reason: `Unknown approval mode "${approve}".`, category: "error" };
  }
  const kind = toolCall?.kind ?? "other";
  const raw = toolCall?.rawInput ?? {};
  const realRoots = roots.map(realPath);

  if (kind === "execute") {
    const line = raw.CommandLine ?? raw.commandLine ?? raw.command ?? toolCall?.title ?? "";
    const c = classifyCommand(String(line), { home });
    if (c.kind === "forbidden") {
      return { action: "deny", reason: c.reason, category: "forbidden command" };
    }
    if (c.kind === "read-only") {
      return approve === "all"
        ? { action: "ask", reason: "Every action needs Claude's approval in this job.", category: "read-only command" }
        : { action: "allow", reason: c.reason, category: "read-only command" };
    }
    return approve === "read-only"
      ? { action: "deny", reason: "This is a read-only job (a review): only read-only commands may run. Note it in your report instead.", category: "command" }
      : { action: "ask", reason: c.reason, category: "command" };
  }

  const paths = toolPaths(toolCall, cwd);
  if (paths.some((p) => underSecrets(p, realPath(home)) || underSecrets(p, home))) {
    return { action: "deny", reason: "~/secrets is off limits.", category: "secrets" };
  }

  if (READ_KINDS.has(kind)) {
    return { action: "allow", reason: "reading", category: "read" };
  }

  if (EDIT_KINDS.has(kind)) {
    if (approve === "read-only") {
      return { action: "deny", reason: "This is a read-only job (a review): do not modify files. Note it in your report instead.", category: "edit" };
    }
    if (!paths.length) {
      return { action: "ask", reason: "edit without a recognizable path", category: "edit" };
    }
    const outside = paths.filter((p) => !realRoots.some((r) => isInside(p, r)));
    if (outside.length) {
      return {
        action: "deny",
        reason: `Outside the job's scope: you may only write in ${realRoots.join(", ") || "no folder"} (you tried ${outside[0]}). Do not look for another way: note it in your report and go on.`,
        category: "edit outside scope"
      };
    }
    return approve === "all"
      ? { action: "ask", reason: "Every edit needs Claude's approval in this job.", category: "edit inside scope" }
      : { action: "allow", reason: "edit inside the job's scope", category: "edit inside scope" };
  }

  if (kind === "switch_mode") {
    return { action: "deny", reason: "Stay in the current mode: Claude chose it for this job.", category: "mode" };
  }
  return approve === "read-only"
    ? { action: "deny", reason: `This is a read-only job (a review): "${toolCall?.title ?? kind}" is not allowed.`, category: kind }
    : { action: "ask", reason: `${kind} action`, category: kind };
}
