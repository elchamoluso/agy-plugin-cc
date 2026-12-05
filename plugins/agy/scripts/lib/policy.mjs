// Approval policy for delegated jobs. agy (in ACP "default" mode) asks the client before
// every shell command and before edits outside its folder; the broker answers with this
// policy and escalates the rest to Claude. Like any command-line policy it is a net, not a
// wall, so it only auto-approves what it can fully see: a command is "read-only" when every
// part of the line is a known read-only tool, with options that cannot write or run other
// programs, and nothing hidden ($(…), backticks, variables, eval, odd quoting). Anything else
// goes to Claude. Read-only mode is for reviews.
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
import { fileURLToPath } from "node:url";

export const APPROVE_MODES = ["commands", "all", "read-only"];

// --- Shell parsing ----------------------------------------------------------------------

// Index of the ")" that closes a group opened just before `start` ($(, <(, >( or (), or the
// end of the text.
function closeParen(text, start) {
  let depth = 1;
  for (let j = start; j < text.length; j += 1) {
    const ch = text[j];
    if (ch === "\\") {
      j += 1;
    } else if (ch === "'") {
      const end = text.indexOf("'", j + 1);
      if (end === -1) {
        return text.length;
      }
      j = end;
    } else if (ch === "\"") {
      let k = j + 1;
      while (k < text.length && text[k] !== "\"") {
        k += text[k] === "\\" ? 2 : 1;
      }
      j = k;
    } else if (ch === "`") {
      j = closeBacktick(text, j + 1);
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return j;
      }
    }
  }
  return text.length;
}

function closeBacktick(text, start) {
  for (let j = start; j < text.length; j += 1) {
    if (text[j] === "\\") {
      j += 1;
    } else if (text[j] === "`") {
      return j;
    }
  }
  return text.length;
}

// Does the "$" at text[i] start an expansion we cannot see? $HOME is kept as text instead:
// the path checks know what it is.
function hiddenExpansion(text, i) {
  const rest = text.slice(i + 1, i + 8);
  if (/^(HOME(?![A-Za-z0-9_])|\{HOME\})/.test(rest)) {
    return false;
  }
  return /^[A-Za-z_{0-9@*#?$!-]/.test(rest);
}

// Splits one shell line into simple commands. Each command is { argv, redirects, expands }:
// `expands` when a word holds a variable. `opaque` is set when part of the line cannot be
// seen ($(…), backticks, <(…), $'…', unclosed quotes); `substitutions` keeps the text of the
// hidden parts, so the forbidden rules can still look inside them.
export function parseShell(line) {
  const commands = [];
  const substitutions = [];
  let argv = [];
  let redirects = [];
  let expands = false;
  let word = null; // null = no word in progress
  let quoted = false; // the word had quotes or escapes (an unquoted heredoc delimiter expands its body)
  let opaque = false;
  let pendingRedirect = null; // operator waiting for its target word
  const heredocs = [];
  const text = String(line ?? "");

  const add = (s) => {
    word = (word ?? "") + s;
  };
  const endWord = () => {
    if (word === null) {
      return;
    }
    if (pendingRedirect) {
      if (pendingRedirect.startsWith("<<")) {
        heredocs.push({ delimiter: word, stripTabs: pendingRedirect === "<<-", quoted });
      } else {
        redirects.push({ op: pendingRedirect, target: word });
      }
      pendingRedirect = null;
    } else {
      argv.push(word);
    }
    word = null;
    quoted = false;
  };
  const endCommand = () => {
    endWord();
    if (pendingRedirect) {
      opaque = true; // an operator without its word: a syntax error, do not guess
      pendingRedirect = null;
    }
    if (argv.length || redirects.length) {
      commands.push({ argv, redirects, expands });
    }
    argv = [];
    redirects = [];
    expands = false;
  };
  // $( … ), $(( … )), ` … `, <( … ) or >( … ) starting at i: kept whole in the word, its
  // text recorded. Returns the index of its last character.
  const substitution = (i) => {
    opaque = true;
    const backtick = text[i] === "`";
    const start = backtick ? i + 1 : i + 2;
    const end = backtick ? closeBacktick(text, start) : closeParen(text, start);
    substitutions.push(text.slice(start, end));
    return Math.min(end, text.length - 1);
  };
  const startsSubstitution = (i) =>
    text[i] === "`" || (text[i] === "$" && text[i + 1] === "(") || ((text[i] === "<" || text[i] === ">") && text[i + 1] === "(");

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\") {
      if (text[i + 1] === "\n") {
        i += 1;
      } else if (i + 1 < text.length) {
        add(text[i + 1]);
        quoted = true;
        i += 1;
      } else {
        add("\\");
      }
      continue;
    }
    if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      quoted = true;
      if (end === -1) {
        opaque = true;
        add(text.slice(i + 1));
        break;
      }
      add(text.slice(i + 1, end));
      i = end;
      continue;
    }
    if (ch === "$" && text[i + 1] === "'") {
      // ANSI-C quoting: \' does not close it, and escapes can spell anything.
      opaque = true;
      quoted = true;
      let j = i + 2;
      while (j < text.length && text[j] !== "'") {
        j += text[j] === "\\" ? 2 : 1;
      }
      add(text.slice(i + 2, Math.min(j, text.length)).replace(/\\(.)/gs, "$1"));
      if (j >= text.length) {
        break;
      }
      i = j;
      continue;
    }
    if (ch === "\"") {
      quoted = true;
      let j = i + 1;
      let value = "";
      while (j < text.length && text[j] !== "\"") {
        if (text[j] === "\\" && j + 1 < text.length && "\"\\$`\n".includes(text[j + 1])) {
          if (text[j + 1] !== "\n") {
            value += text[j + 1];
          }
          j += 2;
          continue;
        }
        if (text[j] === "`" || (text[j] === "$" && text[j + 1] === "(")) {
          const end = substitution(j);
          value += text.slice(j, end + 1);
          j = end + 1;
          continue;
        }
        if (text[j] === "$" && hiddenExpansion(text, j)) {
          expands = true;
        }
        value += text[j];
        j += 1;
      }
      if (j >= text.length) {
        opaque = true;
      }
      add(value);
      i = j;
      continue;
    }
    if (startsSubstitution(i)) {
      const end = substitution(i);
      add(text.slice(i, end + 1));
      i = end;
      continue;
    }
    if (ch === "$" && hiddenExpansion(text, i)) {
      expands = true;
    }
    if (ch === " " || ch === "\t") {
      endWord();
      continue;
    }
    if (ch === "\n") {
      endCommand();
      // Heredoc bodies are data, unless the delimiter was unquoted: then bash expands
      // $(…) and backticks inside them.
      while (heredocs.length) {
        const { delimiter, stripTabs, quoted: literal } = heredocs.shift();
        let next = text.indexOf("\n", i + 1);
        while (true) {
          const lineEnd = next === -1 ? text.length : next;
          let body = text.slice(i + 1, lineEnd);
          if (stripTabs) {
            body = body.replace(/^\t+/, "");
          }
          i = lineEnd;
          if (body === delimiter) {
            break;
          }
          if (!literal && /`|\$\(/.test(body)) {
            opaque = true;
            substitutions.push(body);
          }
          if (next === -1) {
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
      if (word !== null && !quoted && /^\d+$/.test(word)) {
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
        // >&2, 2>&1, <&0, >&-: duplicating a descriptor. Anything else after >& is a file
        // (stdout and stderr both go there, as with &>).
        let j = i + 2;
        while (j < text.length && /\d/.test(text[j])) {
          j += 1;
        }
        if (text[j] === "-") {
          j += 1;
        }
        if (j > i + 2 && (j >= text.length || /[\s;|&()<>]/.test(text[j]))) {
          i = j - 1;
          continue;
        }
        i += 1;
        if (!op.includes(">")) {
          opaque = true;
        }
        pendingRedirect = op.includes(">") ? `${op}&` : "<&";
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
    add(ch);
  }
  endCommand();
  return { commands, opaque, substitutions };
}

// Words that only shape the line: `{ ls; }`, `if test -f x; then cat x; fi`.
const RESERVED = new Set(["{", "}", "!", "if", "then", "else", "elif", "fi", "do", "done", "while", "until"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
// Assignments that cannot make a read-only tool run something else.
const SAFE_ASSIGNMENT = /^((LC_[A-Z]+|LANG|LANGUAGE|TZ|NO_COLOR|FORCE_COLOR|TERM|COLUMNS|LINES)=[A-Za-z0-9_.:@+-]*|(GIT_PAGER|PAGER)=(cat)?)$/;
// A program called by path counts only from the system folders.
const SYSTEM_BIN = /^\/(usr\/)?(local\/)?s?bin\/[^/]+$/;
// Wrappers run the command after their options; the options listed take a value.
const WRAPPERS = {
  env: ["-u", "--unset", "-C", "--chdir", "-P"],
  command: [],
  builtin: [],
  exec: ["-a"],
  time: ["-f", "--format", "-o", "--output"],
  nice: ["-n", "--adjustment"],
  timeout: ["-s", "--signal", "-k", "--kill-after"],
  stdbuf: ["-i", "-o", "-e", "--input", "--output", "--error"],
  nohup: [],
  sudo: ["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-T", "-U", "--user", "--group", "--chdir", "--prompt", "--host"],
  doas: ["-u", "-C"],
  xargs: ["-I", "-n", "-P", "-L", "-d", "-E", "-s", "-a", "--max-args", "--max-procs", "--max-lines", "--delimiter", "--eof", "--max-chars", "--arg-file", "--replace"]
};
// Wrappers that keep a read-only command read-only (nohup writes nohup.out; sudo, doas and
// xargs change who runs it or with what).
const TRUSTED_WRAPPERS = new Set(["env", "command", "builtin", "exec", "time", "nice", "timeout", "stdbuf"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
// Runners download or run packages: unwrapped for the forbidden rules, never read-only.
const RUNNERS = new Set(["npx", "bunx", "pnpx", "uvx"]);
const SUB_RUNNERS = { npm: ["exec", "x"], pnpm: ["dlx", "exec"], yarn: ["dlx", "exec"], bun: ["x"], pipx: ["run"], uv: ["run"] };

// Strips assignments, wrappers (env, timeout 10, nice…) and runners (npx…), and enters
// `bash -c '…'`, eval and the hidden parts of the line. Returns { commands, opaque }; each
// command is { argv, redirects, words, trusted, expands }: `words` as written, and
// `trusted` false when something around the command could make it do more than it says.
export function simpleCommands(line, depth = 0) {
  const parsed = parseShell(line);
  let opaque = parsed.opaque;
  const out = [];
  // Commands inside another command's text: checked for the forbidden rules, never trusted.
  const nested = (text) => {
    if (depth >= 3) {
      opaque = true;
      return;
    }
    const inner = simpleCommands(text, depth + 1);
    opaque = opaque || inner.opaque;
    out.push(...inner.commands.map((c) => ({ ...c, trusted: false })));
  };
  for (const text of parsed.substitutions) {
    nested(text);
  }

  for (const { argv: words, redirects, expands } of parsed.commands) {
    let argv = [...words];
    let trusted = true;
    let handled = false;
    for (let round = 0; round < 8 && argv.length && !handled; round += 1) {
      const before = argv.length;
      while (argv.length && RESERVED.has(argv[0])) {
        argv.shift();
      }
      while (argv.length && ASSIGNMENT.test(argv[0])) {
        trusted = trusted && SAFE_ASSIGNMENT.test(argv[0]);
        argv.shift();
      }
      if (!argv.length) {
        break;
      }
      const name = path.basename(argv[0]);
      if (argv[0].includes("/") && !SYSTEM_BIN.test(argv[0])) {
        trusted = false;
      }

      if (name === "command" && argv.slice(1).some((a) => /^-[a-zA-Z]*[vV]/.test(a))) {
        argv = ["which", ...argv.slice(1).filter((a) => !a.startsWith("-"))]; // only looks the name up
        break;
      }
      if (Object.hasOwn(WRAPPERS, name)) {
        trusted = trusted && TRUSTED_WRAPPERS.has(name);
        let k = 1;
        while (k < argv.length) {
          const a = argv[k];
          if (a === "--") {
            k += 1;
            break;
          }
          if (name === "env" && ASSIGNMENT.test(a)) {
            trusted = trusted && SAFE_ASSIGNMENT.test(a);
            k += 1;
            continue;
          }
          if (!a.startsWith("-") || a === "-") {
            break;
          }
          if (name === "env" && (a === "-S" || a === "--split-string" || a.startsWith("--split-string=") || /^-[a-zA-Z]*S/.test(a))) {
            // env -S 'cmd args': the string is a command line of its own.
            const inline = a.startsWith("--split-string=") ? a.slice(15) : a === "-S" || a === "--split-string" ? null : a.slice(a.indexOf("S") + 1);
            const rest = inline !== null && inline !== "" ? [inline, ...argv.slice(k + 1)] : argv.slice(k + 1);
            opaque = true;
            nested(rest.join(" "));
            handled = true;
            break;
          }
          if (name === "env" && /^(-C|--chdir|-P)/.test(a)) {
            trusted = false;
          }
          if (name === "time" && /^(-o|--output)/.test(a)) {
            trusted = false; // GNU time -o writes a file
          }
          k += WRAPPERS[name].includes(a) ? 2 : 1;
        }
        if (handled) {
          break;
        }
        argv = argv.slice(k);
        if (name === "timeout" && argv.length && /^\d/.test(argv[0])) {
          argv.shift();
        }
        continue;
      }
      if (RUNNERS.has(name) || (SUB_RUNNERS[name] && SUB_RUNNERS[name].includes(argv[1]))) {
        trusted = false;
        argv = argv.slice(RUNNERS.has(name) ? 1 : 2);
        while (argv.length && argv[0].startsWith("-")) {
          const a = argv.shift();
          if (a === "-c" || a === "--call") {
            nested(argv.shift() ?? "");
          } else if (a === "-p" || a === "--package" || a === "--from" || a === "--with") {
            argv.shift();
          } else if (a === "--") {
            break;
          }
        }
        continue;
      }
      if (SHELLS.has(name)) {
        // Only options before the first other word count: in `bash script.sh -c ls` the
        // script runs and "-c ls" are its arguments.
        let k = 1;
        let command = -1;
        let plain = true;
        while (k < argv.length) {
          const a = argv[k];
          if (/^[-+][oO]$/.test(a)) {
            plain = plain && a === "-o" && ["pipefail", "errexit", "nounset", "xtrace", "noglob"].includes(argv[k + 1]);
            k += 2;
            continue;
          }
          if (/^-[A-Za-z]+$/.test(a)) {
            plain = plain && /^-[celuxvfn]+$/.test(a);
            k += 1;
            if (a.includes("c")) {
              command = k;
              break;
            }
            continue;
          }
          if (a.startsWith("--")) {
            plain = false; // --rcfile, --init-file, --login…
            k += a === "--rcfile" || a === "--init-file" ? 2 : 1;
            continue;
          }
          break;
        }
        if (command !== -1 && argv[command] !== undefined) {
          if (depth >= 3) {
            opaque = true;
            break; // stays as `bash`: not read-only
          }
          const inner = simpleCommands(argv[command], depth + 1);
          opaque = opaque || inner.opaque;
          out.push(...inner.commands.map((c) => ({ ...c, trusted: c.trusted && trusted && plain })));
          if (redirects.length) {
            out.push({ argv: [":"], redirects, words: [], trusted, expands });
          }
          handled = true;
          argv = [];
        }
        break;
      }
      if (name === "eval") {
        opaque = true;
        nested(argv.slice(1).join(" "));
        break;
      }
      if (argv.length === before) {
        break;
      }
    }
    if (handled) {
      continue;
    }
    if (!argv.length && !redirects.length && !words.length) {
      continue;
    }
    if (!argv.length) {
      // Only assignments (or reserved words): `PATH=./bin; ls` changes what later commands run.
      argv = [":"];
    }
    argv[0] = path.basename(argv[0]);
    out.push({ argv, redirects, words, trusted, expands });
  }
  return { commands: out, opaque };
}

// --- Paths ------------------------------------------------------------------------------

// Absolute and normalized, with every symlink resolved the way the system would: one
// component at a time, so `link/..` goes up from the link's target, and a symlink whose
// target does not exist yet still counts as that target. What does not exist stays as
// written. A relative path is taken from `cwd`.
export function realPath(p, { cwd = process.cwd() } = {}) {
  const text = String(p);
  const queue = (text.startsWith("/") ? text : `${cwd}/${text}`).split("/").filter((c) => c && c !== ".");
  let current = "/";
  let missing = false;
  let hops = 0;
  while (queue.length) {
    const part = queue.shift();
    if (part === "..") {
      current = path.dirname(current);
      continue;
    }
    const next = current === "/" ? `/${part}` : `${current}/${part}`;
    if (missing) {
      current = next;
      continue;
    }
    let stat = null;
    try {
      stat = fs.lstatSync(next);
    } catch {
      missing = true;
      current = next;
      continue;
    }
    if (stat.isSymbolicLink() && hops < 40) {
      hops += 1;
      let target = "";
      try {
        target = fs.readlinkSync(next);
      } catch {
        missing = true;
        current = next;
        continue;
      }
      if (target.startsWith("/")) {
        current = "/";
      }
      queue.unshift(...target.split("/").filter((c) => c && c !== "."));
      continue;
    }
    current = next;
  }
  return current;
}

export function isInside(target, root) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function username() {
  try {
    return os.userInfo().username;
  } catch {
    return null;
  }
}

// ~, ~user, $HOME and ${HOME} → the home folder.
export function expandHome(value, home = os.homedir()) {
  let v = String(value);
  const user = username();
  v = v.replace(/^~(?=\/|$)/, home);
  if (user && v.startsWith(`~${user}`) && (v.length === user.length + 1 || v[user.length + 1] === "/")) {
    v = home + v.slice(user.length + 1);
  }
  return v.replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, home);
}

const GLOB = /[*?[]/;

function globMatches(pattern, name) {
  if (!GLOB.test(pattern)) {
    return pattern === name;
  }
  let re = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*") {
      re += "[^/]*";
    } else if (ch === "?") {
      re += "[^/]";
    } else if (ch === "[") {
      const end = pattern.indexOf("]", i + 2);
      if (end === -1) {
        re += "\\[";
        continue;
      }
      let body = pattern.slice(i + 1, end);
      if (body.startsWith("!") || body.startsWith("^")) {
        body = `^${body.slice(1)}`;
      }
      re += `[${body.replace(/\\/g, "\\\\")}]`;
      i = end;
    } else {
      re += ch.replace(/[.+^${}()|\\]/g, "\\$&");
    }
  }
  try {
    return new RegExp(`^${re}$`).test(name);
  } catch {
    return true; // a pattern we cannot read: assume it matches
  }
}

// a{b,c}d → abd acd (one level at a time, at most 64 results).
function braceExpand(word, depth = 0) {
  const m = /\{([^{}]*,[^{}]*)\}/.exec(word);
  if (!m || depth > 4) {
    return [word];
  }
  const out = [];
  for (const alt of m[1].split(",").slice(0, 16)) {
    out.push(...braceExpand(word.slice(0, m.index) + alt + word.slice(m.index + m[0].length), depth + 1));
    if (out.length >= 64) {
      break;
    }
  }
  return out.slice(0, 64);
}

function lexical(abs) {
  const parts = [];
  for (const c of abs.split("/")) {
    if (!c || c === ".") {
      continue;
    }
    if (c === "..") {
      parts.pop();
    } else {
      parts.push(c);
    }
  }
  return parts;
}

const secretsCache = new Map();
function secretsFolders(home) {
  if (!secretsCache.has(home)) {
    const homes = [...new Set([path.resolve(home), realPath(home)])];
    secretsCache.set(home, homes.map((h) => path.join(h, "secrets")));
  }
  return secretsCache.get(home);
}

// Could the absolute path `abs` (globs allowed) be ~/secrets or something inside it?
function inSecrets(abs, home) {
  for (const secrets of secretsFolders(home)) {
    const want = lexical(secrets);
    const got = lexical(abs);
    if (got.length >= want.length && want.every((c, i) => globMatches(got[i], c))) {
      return true;
    }
  }
  if (!GLOB.test(abs)) {
    const real = realPath(abs);
    return secretsFolders(home).some((s) => isInside(real, s));
  }
  return false;
}

// Is the absolute path ~/secrets or a folder that holds it (~, /home, /)?
function holdsSecrets(abs, home) {
  if (GLOB.test(abs)) {
    return false;
  }
  return secretsFolders(home).some((s) => isInside(s, path.resolve(abs)) || isInside(s, realPath(abs)));
}

// A word from a command line (or an option's value after "=") that could name ~/secrets.
// `cwd` null means the command's folder is unknown: then any relative "secrets" counts.
function wordInSecrets(word, { home, cwd }) {
  const values = [word];
  const eq = word.indexOf("=");
  if (eq !== -1) {
    values.push(word.slice(eq + 1));
  }
  for (const value of values.flatMap((v) => braceExpand(v))) {
    const v = expandHome(value, home);
    if (!v) {
      continue;
    }
    if (v.startsWith("/")) {
      if (inSecrets(v, home)) {
        return true;
      }
    } else if (cwd) {
      if (inSecrets(`${cwd}/${v}`, home)) {
        return true;
      }
    } else if (v.split("/").some((c) => globMatches(c, "secrets"))) {
      return true;
    }
  }
  return false;
}

// .git/config, .git/hooks/… (also in submodules and worktrees): git's own settings and the
// scripts it runs. Edited there, they turn a later `git status` into any program.
export function gitInternal(p) {
  const parts = String(p).split("/");
  const at = parts.indexOf(".git");
  return at !== -1 && parts.slice(at + 1).some((c) => /^(config|config\.worktree|hooks)$/.test(c));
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
// Tools whose --version or --help only prints (and does not load the project's config).
const VERSION_OK = new Set([
  "node", "npm", "pnpm", "yarn", "python", "python3", "pip", "pip3", "uv", "deno", "bun", "go", "cargo",
  "rustc", "java", "javac", "ruby", "perl", "php", "gh", "agy", "make", "cmake", "gcc", "g++", "clang",
  "docker", "podman", "wrangler", "vercel", "firebase", "gcloud", "gws", "clasp", "tsc", "curl", "wget",
  "ffmpeg", "ffprobe", "pandoc", "sqlite3", "psql", "kubectl", "terraform", "aws", "az"
]);
const GIT_READ = new Set([
  "status", "diff", "log", "show", "rev-parse", "ls-files", "ls-tree", "blame", "describe", "grep",
  "shortlog", "cat-file", "merge-base", "whatchanged", "name-rev", "count-objects", "check-ignore",
  "version", "help", "rev-list", "for-each-ref", "show-ref", "annotate", "range-diff"
]);
const GIT_GLOBAL_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]);
const GIT_GLOBAL_SAFE = new Set([
  "--no-pager", "-P", "--no-optional-locks", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs",
  "--icase-pathspecs", "--no-replace-objects", "--bare", "--no-advice", "-C", "--git-dir", "--work-tree", "--namespace"
]);
const DEPLOYERS = new Set(["wrangler", "vercel", "firebase", "netlify", "fly", "flyctl", "gcloud", "cf", "railway", "heroku", "clasp"]);
const MAILERS = new Set(["sendmail", "mail", "mailx", "mutt", "msmtp", "swaks"]);
const LOGIN_CLIS = new Set([
  "npm", "pnpm", "yarn", "gh", "gcloud", "gws", "clasp", "docker", "podman", "wrangler", "firebase", "vercel",
  "netlify", "fly", "flyctl", "heroku", "railway", "cf", "az", "aws", "agy", "gemini", "claude", "codex",
  "huggingface-cli", "op", "bw", "cargo", "gem", "twine", "supabase", "doctl", "gcuenta"
]);
const GH_WRITES = {
  pr: ["create", "merge", "close", "comment", "review", "edit", "ready", "reopen", "lock", "unlock"],
  issue: ["create", "comment", "close", "edit", "reopen", "delete", "transfer", "lock", "unlock", "pin", "unpin", "develop"],
  release: ["create", "upload", "delete", "edit", "delete-asset"],
  repo: ["create", "delete", "edit", "rename", "archive", "unarchive", "fork", "sync", "deploy-key"],
  gist: ["create", "edit", "delete"],
  workflow: ["run", "enable", "disable"],
  run: ["rerun", "cancel", "delete"],
  label: ["create", "edit", "delete", "clone"],
  secret: null,
  variable: null,
  ruleset: null
};
const SAFE_SINKS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty", "/dev/fd/1", "/dev/fd/2"]);

function gitSubcommand(argv) {
  let trusted = true;
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (GIT_GLOBAL_VALUE.has(a)) {
      trusted = trusted && GIT_GLOBAL_SAFE.has(a); // -c and --config-env set any config
      i += 1;
      continue;
    }
    if (a.startsWith("-")) {
      trusted = trusted && (GIT_GLOBAL_SAFE.has(a) || /^--(git-dir|work-tree|namespace)=/.test(a));
      continue;
    }
    return { name: a, args: argv.slice(i + 1), trusted };
  }
  return { name: null, args: [], trusted };
}

function gitIsReadOnly(argv) {
  const { name, args, trusted } = gitSubcommand(argv);
  if (!trusted) {
    return false;
  }
  if (name === null) {
    return argv.slice(1).every((a) => ["--version", "--help", "-h"].includes(a));
  }
  // Options that write a file or run a program, wherever they appear.
  if (args.some((a) => a === "--output" || a.startsWith("--output=") || a === "--ext-diff" || a.startsWith("--open-files-in-pager"))) {
    return false;
  }
  if (name === "grep" && args.some((a) => /^-[a-zA-Z]*O/.test(a))) {
    return false;
  }
  if (GIT_READ.has(name)) {
    return name !== "help" || !args.some((a) => /^(-w|--web|-i|--info)$/.test(a));
  }
  const options = args.filter((a) => a.startsWith("-"));
  const positional = args.filter((a) => !a.startsWith("-"));
  switch (name) {
    case "branch":
      return positional.length === 0 && !options.some((o) => /^(-[dDmMcCuf]|--(delete|move|copy|force|set-upstream|unset-upstream|edit-description))/.test(o));
    case "tag":
      return !options.some((o) => /^(-[dafsmFue]|--(delete|annotate|force|sign|message|file|edit|local-user|create-reflog))/.test(o)) &&
        (positional.length === 0 || options.some((o) => o === "-l" || o === "--list"));
    case "remote":
      // `remote show` contacts the remote (and runs core.sshCommand) unless given -n.
      return positional.length === 0 || positional[0] === "get-url" || (positional[0] === "show" && options.includes("-n"));
    case "stash":
      return ["list", "show"].includes(positional[0]);
    case "config":
      return (options.some((o) => ["--get", "--get-all", "--get-regexp", "--list", "-l"].includes(o)) || ["get", "list"].includes(positional[0])) &&
        !options.some((o) => /^(-e|--edit|--add|--unset|--unset-all|--replace-all|--rename-section|--remove-section)$/.test(o));
    case "worktree":
      return positional[0] === "list";
    case "reflog":
      return positional.length === 0 || positional[0] === "show";
    default:
      return false;
  }
}

// Literal mentions of ~/secrets anywhere in a line (a last net for what parsing misses).
function mentionsSecrets(token, home) {
  const value = String(token);
  const forms = [`${home}/secrets`, "~/secrets", "$HOME/secrets", "${HOME}/secrets"];
  return forms.some((f) => {
    const at = value.indexOf(f);
    return at !== -1 && (at + f.length === value.length || !/[A-Za-z0-9_.-]/.test(value[at + f.length])) &&
      (at === 0 || /[\s='"(:]/.test(value[at - 1]));
  });
}

// Why a simple command may never run in a job (or null).
function forbiddenReason(argv, home) {
  const [cmd] = argv;
  const words = argv.slice(1);
  const plain = words.filter((w) => !w.startsWith("-"));
  if (cmd === "git" && gitSubcommand(argv).name === "push") {
    return "git push is not done in a delegated job: Claude pushes, with the user's OK.";
  }
  if ((["npm", "pnpm", "yarn", "cargo", "gem", "twine", "uv", "poetry", "bun"].includes(cmd) && words.some((w) => w === "publish" || w === "upload" || w === "push")) ||
    (["docker", "podman"].includes(cmd) && plain[0] === "push")) {
    return "Publishing packages is not done in a delegated job: Claude does it, with the user's OK.";
  }
  if (cmd === "gh") {
    const ghWords = [];
    for (let i = 0; i < words.length; i += 1) {
      if (["-R", "--repo", "--hostname"].includes(words[i])) {
        i += 1;
      } else if (!words[i].startsWith("-")) {
        ghWords.push(words[i]);
      }
    }
    const [group, action] = ghWords;
    const writes = Object.hasOwn(GH_WRITES, group) && (GH_WRITES[group] === null || GH_WRITES[group].includes(action));
    const apiWrite = group === "api" && words.some((w, i) =>
      ((w === "-X" || w === "--method") && !/^get$/i.test(words[i + 1] ?? "")) || /^--method=(?!get$)/i.test(w) ||
      /^(-f|-F|--field|--raw-field|--input)/.test(w));
    if (writes || apiWrite) {
      return "Changing things on GitHub is not done in a delegated job: Claude does it, with the user's OK.";
    }
  }
  if (DEPLOYERS.has(cmd) && words.some((w) => ["deploy", "publish", "--prod", "promote"].includes(w) || (cmd === "clasp" && w === "push"))) {
    return "Deploying is not done in a delegated job: Claude does it, with the user's OK.";
  }
  const isLogin = (w) => w === "login" || w === "adduser" || /^login:/.test(w ?? "");
  const auth = plain.findIndex((w) => w === "auth" || w === "sso");
  if ((LOGIN_CLIS.has(cmd) && (isLogin(plain[0]) || (auth !== -1 && auth < 3 && plain.slice(auth + 1, auth + 3).some(isLogin)) ||
    (isLogin(plain[1]) && !["test", "run", "exec", "x", "dlx"].includes(plain[0])))) || (cmd === "gcloud" && plain[0] === "init")) {
    return "Logging in is not done in a delegated job: the user does it.";
  }
  if (MAILERS.has(cmd) || (cmd === "gws" && (
    (words.includes("gmail") && words.some((w) => ["+send", "send", "+reply", "+reply-all", "+forward"].includes(w))) ||
    (words.includes("chat") && (words.includes("+send") || (words.includes("messages") && words.includes("create"))))))) {
    return "Sending messages is not done in a delegated job: Claude prepares drafts and the user sends them.";
  }
  return null;
}

function writesFile(redirects) {
  return redirects.some(({ op, target }) => op.includes(">") && !SAFE_SINKS.has(target));
}

// Option values that are not paths, so they are not counted as positionals.
function positionals(args, valueOptions) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    if (valueOptions.includes(args[i])) {
      i += 1;
    } else if (args[i] === "--") {
      out.push(...args.slice(i + 1));
      break;
    } else if (!args[i].startsWith("-") || args[i] === "-") {
      out.push(args[i]);
    }
  }
  return out;
}

// A sed script that only prints and edits the stream: addresses, then p d q = l n N g G h H
// x z P F, s/…/…/ with g p i I m M or a number, y/…/…/, and blocks. No e, w, r, a, i, c,
// labels…
export function sedScriptIsSafe(script) {
  const s = String(script);
  let i = 0;
  const regex = (delim) => {
    while (i < s.length && s[i] !== delim) {
      i += s[i] === "\\" ? 2 : 1;
    }
    if (i >= s.length) {
      return false;
    }
    i += 1;
    return true;
  };
  const address = () => {
    if (/\d/.test(s[i] ?? "")) {
      while (/[\d~]/.test(s[i] ?? "")) {
        i += 1;
      }
      return true;
    }
    if (s[i] === "$") {
      i += 1;
      return true;
    }
    if (s[i] === "/" || s[i] === "\\") {
      const custom = s[i] === "\\";
      const delim = custom ? s[i + 1] : "/";
      if (!delim || /[\s\\]/.test(delim)) {
        return null;
      }
      i += custom ? 2 : 1;
      if (!regex(delim)) {
        return null;
      }
      while (/[IM]/.test(s[i] ?? "")) {
        i += 1;
      }
      return true;
    }
    return false;
  };
  const spaces = () => {
    while (s[i] === " " || s[i] === "\t") {
      i += 1;
    }
  };
  const SIMPLE = new Set(["p", "d", "D", "q", "Q", "=", "l", "n", "N", "g", "G", "h", "H", "x", "z", "P", "F", "{", "}"]);
  while (true) {
    while (i < s.length && /[\s;]/.test(s[i])) {
      i += 1;
    }
    if (i >= s.length) {
      return true;
    }
    if (s[i] === "#") {
      while (i < s.length && s[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    const first = address();
    if (first === null) {
      return false;
    }
    if (first) {
      spaces();
      if (s[i] === ",") {
        i += 1;
        spaces();
        if (s[i] === "+" || s[i] === "~") {
          i += 1;
          if (!/\d/.test(s[i] ?? "")) {
            return false;
          }
          while (/\d/.test(s[i] ?? "")) {
            i += 1;
          }
        } else if (!address()) {
          return false;
        }
      }
    }
    spaces();
    if (s[i] === "!") {
      i += 1;
      spaces();
    }
    const c = s[i];
    if (c === undefined) {
      return false;
    }
    i += 1;
    if (SIMPLE.has(c)) {
      if (["q", "Q", "l"].includes(c)) {
        spaces();
        while (/\d/.test(s[i] ?? "")) {
          i += 1;
        }
      }
      continue;
    }
    if (c === "s" || c === "y") {
      const delim = s[i];
      if (!delim || /[\s\\]/.test(delim)) {
        return false;
      }
      i += 1;
      if (!regex(delim) || !regex(delim)) {
        return false;
      }
      while (c === "s" && /[gpiImM0-9]/.test(s[i] ?? "")) {
        i += 1;
      }
      continue;
    }
    return false;
  }
}

function sedIsReadOnly(args) {
  if (args.includes("--sandbox") && !args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith("--in-place"))) {
    return true; // GNU sed --sandbox refuses e, w and r itself
  }
  const scripts = [];
  let named = false; // a script came from -e
  let positional = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "-e" || a === "--expression") {
      if (i + 1 >= args.length) {
        return false;
      }
      scripts.push(args[i + 1]);
      named = true;
      i += 1;
    } else if (a.startsWith("--expression=")) {
      scripts.push(a.slice("--expression=".length));
      named = true;
    } else if (["--quiet", "--silent", "--regexp-extended", "--separate", "--unbuffered", "--null-data", "--posix", "--debug"].includes(a) || /^-[nErsuz]+$/.test(a)) {
      // printing options
    } else if (/^-[nErsuz]*e$/.test(a)) {
      if (i + 1 >= args.length) {
        return false;
      }
      scripts.push(args[i + 1]);
      named = true;
      i += 1;
    } else if (a === "--") {
      break;
    } else if (a.startsWith("-") && a !== "-") {
      return false; // -i, -f, -l, --in-place, --file…
    } else if (!named && !positional) {
      scripts.push(a);
      positional = true;
    }
  }
  return scripts.length > 0 && scripts.every(sedScriptIsSafe);
}

function recursiveReader(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === "rg" || cmd === "ag") {
    return true;
  }
  if (["grep", "egrep", "fgrep"].includes(cmd)) {
    return rest.some((a, i) => /^-[a-zA-Z]*[rR]/.test(a) || /^--(recursive|dereference-recursive|directories=recurse)$/.test(a) || (a === "-d" && rest[i + 1] === "recurse"));
  }
  if (cmd === "diff") {
    return rest.some((a) => /^-[a-zA-Z]*r/.test(a) || a === "--recursive");
  }
  return false;
}

function isReadOnly({ argv, redirects, trusted, expands }) {
  if (!trusted || expands || writesFile(redirects)) {
    return false;
  }
  const [cmd] = argv;
  const rest = argv.slice(1);
  if (rest.length === 1 && ["--version", "--help", "-V", "-h"].includes(rest[0]) && (READ_ONLY.has(cmd) || VERSION_OK.has(cmd))) {
    return true;
  }
  if (!READ_ONLY.has(cmd)) {
    return false;
  }
  switch (cmd) {
    case "git":
      return gitIsReadOnly(argv);
    case "sed":
      return sedIsReadOnly(rest);
    case "find":
      return !rest.some((a) => /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/.test(a));
    case "sort":
      return !rest.some((a) => /^-[a-zA-Z]*[oT]/.test(a) || /^--(output|compress-program|temporary-directory)/.test(a));
    case "uniq":
      return positionals(rest, ["-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"]).length <= 1;
    case "xxd":
      return !rest.some((a) => /^-r/.test(a)) &&
        positionals(rest, ["-c", "-cols", "-g", "-groupsize", "-l", "-len", "-s", "-seek", "-o", "-offset", "-n", "-name"]).length <= 1;
    case "tree":
      return !rest.some((a) => /^-[a-zA-Z]*[oR]/.test(a) || a.startsWith("--output"));
    case "fd":
    case "fdfind":
      return !rest.some((a) => /^-[a-zA-Z]*[xX]/.test(a) || a.startsWith("--exec"));
    case "rg":
      return !rest.some((a) => a === "--pre" || a.startsWith("--pre="));
    case "ag":
      return !rest.some((a) => a.startsWith("--pager"));
    case "file":
      return !rest.some((a) => /^-[a-zA-Z]*C/.test(a) || a === "--compile");
    case "date":
      return !rest.some((a) => /^-s/.test(a) || a.startsWith("--set"));
    case "hostname":
      return rest.every((a) => a.startsWith("-") && !["-F", "--file", "-b", "--boot"].includes(a));
    default:
      return true;
  }
}

// Classifies a whole command line: { kind: "forbidden"|"read-only"|"command", reason }.
// `cwd`: the folder the line runs in (null when unknown), to resolve its relative paths.
export function classifyCommand(line, { home = os.homedir(), cwd = null } = {}) {
  const { commands, opaque } = simpleCommands(line);
  const forbidden = (reason) => ({ kind: "forbidden", reason });
  const SECRETS = "~/secrets is off limits.";
  let dir = cwd;
  for (const c of commands) {
    const why = forbiddenReason(c.argv, home);
    if (why) {
      return forbidden(why);
    }
    const targets = c.redirects.map((r) => r.target);
    if ([...c.words, ...targets].some((w) => wordInSecrets(w, { home, cwd: dir }))) {
      return forbidden(SECRETS);
    }
    if (recursiveReader(c.argv)) {
      const places = c.argv.slice(1).filter((a) => !a.startsWith("-")).map((a) => expandHome(a, home));
      const absolute = places.filter((a) => a.startsWith("/") || dir).map((a) => (a.startsWith("/") ? a : `${dir}/${a}`));
      if (absolute.some((a) => holdsSecrets(a, home)) || (places.length <= 1 && dir && holdsSecrets(dir, home))) {
        return forbidden(`${SECRETS} Search inside the project, not in a folder that holds ~/secrets.`);
      }
    }
    const writes = c.redirects.filter((r) => r.op.includes(">")).map((r) => r.target);
    if (writes.some(gitInternal) || (!isReadOnly(c) && c.words.some((w) => gitInternal(w) || gitInternal(expandHome(w, home))))) {
      return forbidden("Editing git's own config or hooks (.git/config, .git/hooks) is not done in a delegated job.");
    }
    if (c.argv[0] === "cd" || c.argv[0] === "pushd") {
      const target = c.argv.slice(1).find((a) => !a.startsWith("-") || a === "-");
      if (target === undefined) {
        dir = home;
      } else if (target === "-" || c.expands || GLOB.test(target)) {
        dir = null;
      } else {
        const v = expandHome(target, home);
        dir = v.startsWith("/") ? realPath(v) : dir ? realPath(v, { cwd: dir }) : null;
      }
    } else if (c.argv[0] === "popd") {
      dir = null;
    }
  }
  if (mentionsSecrets(line, home)) {
    return forbidden(SECRETS);
  }
  if (!opaque && commands.length && commands.every(isReadOnly)) {
    return { kind: "read-only", reason: "read-only command" };
  }
  return {
    kind: "command",
    reason: opaque ? "the line hides part of itself ($(…), backticks, eval or unusual quoting)" : "command that may change things"
  };
}

// --- Tool paths ---------------------------------------------------------------------------

// Keys of agy's tool arguments that hold paths (TargetFile, AbsolutePath, SearchDirectory,
// DirectoryPath, Cwd…), at any depth.
const PATH_KEY = /(path|paths|file|files|filename|dir|directory|folder|uri|dest|destination|cwd)$/i;

export function toolPaths(toolCall, cwd, { home = os.homedir() } = {}) {
  const found = [];
  for (const loc of Array.isArray(toolCall?.locations) ? toolCall.locations : []) {
    if (typeof loc?.path === "string" && loc.path) {
      found.push(loc.path);
    }
  }
  const walk = (value, key, depth) => {
    if (depth > 5 || value === null || value === undefined) {
      return;
    }
    if (typeof value === "string") {
      if (key && value && PATH_KEY.test(key)) {
        found.push(value);
      }
    } else if (Array.isArray(value)) {
      for (const v of value.slice(0, 100)) {
        walk(v, key, depth + 1);
      }
    } else if (typeof value === "object") {
      for (const [k, v] of Object.entries(value).slice(0, 200)) {
        walk(v, k, depth + 1);
      }
    }
  };
  walk(toolCall?.rawInput, null, 0);
  return [...new Set(found)].flatMap((p) => {
    let value = p;
    if (/^file:/i.test(value)) {
      try {
        value = fileURLToPath(value);
      } catch {
        return [`/${value}`]; // unreadable: a path that is never inside the roots
      }
    } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      return []; // a URL, not a file
    }
    return [realPath(expandHome(value, home), { cwd })];
  });
}

// --- The decision -----------------------------------------------------------------------

const READ_KINDS = new Set(["read", "search", "think"]);
const EDIT_KINDS = new Set(["edit", "delete", "move"]);

// toolCall: the `toolCall` of an ACP session/request_permission (merged with the earlier
// tool_call notification). Returns { action: "allow"|"deny"|"ask", reason, category }.
export function decide(toolCall, { approve = "commands", roots = [], cwd = process.cwd(), home = os.homedir() } = {}) {
  if (!APPROVE_MODES.includes(approve)) {
    return { action: "deny", reason: `Unknown approval mode "${approve}".`, category: "error" };
  }
  const kind = toolCall?.kind ?? "other";
  const raw = toolCall?.rawInput && typeof toolCall.rawInput === "object" ? toolCall.rawInput : {};
  const realRoots = roots.map((r) => realPath(r));
  const readOnlyJob = (what) => `This is a read-only job (a review): ${what}. Note it in your report instead.`;

  const paths = toolPaths(toolCall, cwd, { home });
  if (paths.some((p) => inSecrets(p, home))) {
    return { action: "deny", reason: "~/secrets is off limits.", category: "secrets" };
  }

  if (kind === "execute") {
    const line = [raw.CommandLine, raw.commandLine, raw.command].find((v) => typeof v === "string");
    if (line === undefined) {
      // Never judge a command by its title: it is agy's description, not what runs.
      return approve === "read-only"
        ? { action: "deny", reason: readOnlyJob("this command did not show its command line"), category: "command" }
        : { action: "ask", reason: "the request does not show the command line", category: "command" };
    }
    const where = [raw.Cwd, raw.cwd].find((v) => typeof v === "string" && v);
    const runIn = where ? realPath(expandHome(where, home), { cwd }) : realPath(cwd);
    const c = classifyCommand(line, { home, cwd: runIn });
    if (c.kind === "forbidden") {
      return { action: "deny", reason: c.reason, category: "forbidden command" };
    }
    if (c.kind === "read-only") {
      return approve === "all"
        ? { action: "ask", reason: "Every action needs Claude's approval in this job.", category: "read-only command" }
        : { action: "allow", reason: c.reason, category: "read-only command" };
    }
    return approve === "read-only"
      ? { action: "deny", reason: readOnlyJob("only read-only commands may run"), category: "command" }
      : { action: "ask", reason: c.reason, category: "command" };
  }

  if (READ_KINDS.has(kind)) {
    if (kind === "search" && paths.some((p) => holdsSecrets(p, home))) {
      return { action: "deny", reason: "~/secrets is off limits: search inside the project, not in a folder that holds ~/secrets.", category: "secrets" };
    }
    return { action: "allow", reason: "reading", category: "read" };
  }

  if (EDIT_KINDS.has(kind)) {
    if (approve === "read-only") {
      return { action: "deny", reason: readOnlyJob("do not modify files"), category: "edit" };
    }
    if (!paths.length) {
      return { action: "ask", reason: "edit without a recognizable path", category: "edit" };
    }
    if (paths.some(gitInternal)) {
      return {
        action: "deny",
        reason: "Editing git's own config or hooks (.git/config, .git/hooks) is not done in a delegated job: use git commands, or note it in your report.",
        category: "edit git internals"
      };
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
    ? { action: "deny", reason: readOnlyJob(`"${toolCall?.title ?? kind}" is not allowed`), category: kind }
    : { action: "ask", reason: `${kind} action`, category: kind };
}
