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
  let globs = false; // an unquoted glob, brace or ~user: bash turns the word into other words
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
      commands.push({ argv, redirects, expands, globs });
    }
    argv = [];
    redirects = [];
    expands = false;
    globs = false;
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
  // The body of a heredoc with an unquoted delimiter: bash expands its variables, $(…) and
  // backticks (which may span lines).
  const heredocBody = (body) => {
    for (let j = 0; j < body.length; j += 1) {
      if (body[j] === "\\") {
        j += 1;
      } else if (body[j] === "`" || (body[j] === "$" && body[j + 1] === "(")) {
        const start = body[j] === "`" ? j + 1 : j + 2;
        const end = body[j] === "`" ? closeBacktick(body, start) : closeParen(body, start);
        substitutions.push(body.slice(start, end));
        opaque = true;
        j = end;
      } else if (body[j] === "$" && hiddenExpansion(body, j)) {
        opaque = true;
      }
    }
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
    if (ch === "$" && text[i + 1] === "\"") {
      // $"…": bash may translate it, so what runs is not what is written. The quotes are read
      // next, as plain ones, so the forbidden rules still see their text.
      opaque = true;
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
    // ~ only expands at the start of a word or after = or : (~user, ~+, ~-); HEAD~1 is plain text.
    if ("*?[{}".includes(ch) || (ch === "~" && (word === null || /[=:]$/.test(word)) && !/^($|[/\s;|&()<>])/.test(text.slice(i + 1, i + 2)))) {
      globs = true;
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
        const rows = [];
        let next = text.indexOf("\n", i + 1);
        while (true) {
          const lineEnd = next === -1 ? text.length : next;
          let row = text.slice(i + 1, lineEnd);
          if (stripTabs) {
            row = row.replace(/^\t+/, "");
          }
          i = lineEnd;
          if (row === delimiter) {
            break;
          }
          rows.push(row);
          if (next === -1) {
            break;
          }
          next = text.indexOf("\n", i + 1);
        }
        if (!literal) {
          heredocBody(rows.join("\n"));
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
  env: ["-u", "--unset", "-C", "--chdir", "-P", "-a", "--argv0"],
  command: [],
  builtin: [],
  exec: ["-a"],
  time: ["-f", "--format", "-o", "--output"],
  nice: ["-n", "--adjustment"],
  timeout: ["-s", "--signal", "-k", "--kill-after"],
  stdbuf: ["-i", "-o", "-e", "--input", "--output", "--error"],
  nohup: [],
  sudo: ["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-T", "-U", "-R", "--user", "--group", "--chdir", "--prompt", "--host",
    "--close-from", "--role", "--type", "--other-user", "--command-timeout", "--chroot"],
  doas: ["-u", "-C"],
  // --eof, --replace and --max-lines take their value only attached (--replace={}), never the next word.
  xargs: ["-I", "-n", "-P", "-L", "-d", "-E", "-s", "-a", "--max-args", "--max-procs", "--delimiter", "--max-chars", "--arg-file", "--process-slot-var"]
};
// Every long option of each wrapper, also those without a value: getopt_long takes any prefix
// that fits only one (env --split-s='git push' is --split-string), so they are read that way.
// The shell builtins (command, builtin, exec) have none.
const WRAPPER_LONG = {
  env: ["--ignore-environment", "--null", "--unset", "--chdir", "--split-string", "--block-signal", "--default-signal",
    "--ignore-signal", "--list-signal-handling", "--debug", "--argv0", "--help", "--version"],
  time: ["--format", "--portability", "--output", "--append", "--verbose", "--quiet", "--help", "--version"],
  nice: ["--adjustment", "--help", "--version"],
  timeout: ["--signal", "--kill-after", "--preserve-status", "--foreground", "--verbose", "--help", "--version"],
  stdbuf: ["--input", "--output", "--error", "--help", "--version"],
  nohup: ["--help", "--version"],
  sudo: ["--askpass", "--background", "--bell", "--close-from", "--chdir", "--preserve-env", "--edit", "--group", "--set-home",
    "--help", "--host", "--login", "--remove-timestamp", "--reset-timestamp", "--list", "--non-interactive", "--preserve-groups",
    "--prompt", "--chroot", "--role", "--stdin", "--shell", "--type", "--command-timeout", "--other-user", "--user", "--version",
    "--validate"],
  xargs: ["--null", "--arg-file", "--delimiter", "--eof", "--replace", "--max-lines", "--max-args", "--interactive",
    "--no-run-if-empty", "--max-chars", "--show-limits", "--verbose", "--exit", "--max-procs", "--open-tty", "--process-slot-var",
    "--help", "--version"]
};
// `--name[=value]` with its name written in full when a prefix fits only one option; as written otherwise.
export function fullLongOption(wrapper, a) {
  const eq = a.indexOf("=");
  const name = eq === -1 ? a : a.slice(0, eq);
  const options = WRAPPER_LONG[wrapper] ?? [];
  const fits = options.includes(name) ? [name] : options.filter((o) => o.startsWith(name));
  return fits.length === 1 ? fits[0] + (eq === -1 ? "" : a.slice(eq)) : a;
}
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

  for (const { argv: words, redirects, expands, globs } of parsed.commands) {
    let argv = [...words];
    let trusted = true;
    let handled = false;
    for (let round = 0; round < 64 && argv.length && !handled; round += 1) {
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

      if (name === "command") {
        // `command -v x` only looks the name up; only command's own leading options count.
        let k = 1;
        let lookup = false;
        let known = true;
        while (k < argv.length && argv[k].startsWith("-") && argv[k] !== "--") {
          known = known && /^-[pvV]+$/.test(argv[k]);
          lookup = lookup || /[vV]/.test(argv[k]);
          k += 1;
        }
        if (lookup && known) {
          argv = ["which", ...argv.slice(argv[k] === "--" ? k + 1 : k)];
          break;
        }
      }
      if (Object.hasOwn(WRAPPERS, name)) {
        trusted = trusted && TRUSTED_WRAPPERS.has(name);
        let k = 1;
        while (k < argv.length) {
          const a = argv[k].startsWith("--") && argv[k] !== "--" ? fullLongOption(name, argv[k]) : argv[k];
          if (a === "--") {
            k += 1;
            break;
          }
          if (name === "env" && ASSIGNMENT.test(a)) {
            trusted = trusted && SAFE_ASSIGNMENT.test(a);
            k += 1;
            continue;
          }
          if (!a.startsWith("-") || (a === "-" && name !== "env")) {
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
        if (name === "timeout" && argv.length) {
          argv.shift(); // the duration (5, .5, 1m, inf…)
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
        // -c is a flag: options go on after it, and the script is the first other word.
        let k = 1;
        let hasC = false;
        let plain = true;
        while (k < argv.length) {
          const a = argv[k];
          if (a === "--" || a === "-") {
            k += 1;
            break;
          }
          if (/^[-+][oO]$/.test(a)) {
            plain = plain && a === "-o" && ["pipefail", "errexit", "nounset", "xtrace", "noglob"].includes(argv[k + 1]);
            k += 2;
            continue;
          }
          if (/^[-+][A-Za-z]+$/.test(a)) {
            plain = plain && /^-[celuxvfn]+$/.test(a);
            hasC = hasC || (a.startsWith("-") && a.includes("c"));
            k += 1;
            continue;
          }
          if (a.startsWith("--")) {
            plain = false; // --rcfile, --init-file, --login…
            k += a === "--rcfile" || a === "--init-file" ? 2 : 1;
            continue;
          }
          break;
        }
        const command = hasC ? k : -1;
        if (command !== -1 && argv[command] !== undefined) {
          if (depth >= 3) {
            opaque = true;
            break; // stays as `bash`: not read-only
          }
          const inner = simpleCommands(argv[command], depth + 1);
          opaque = opaque || inner.opaque;
          out.push(...inner.commands.map((c) => ({ ...c, trusted: c.trusted && trusted && plain })));
          if (redirects.length) {
            out.push({ argv: [":"], redirects, words: [], trusted, expands, globs, direct: false });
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
    // Run as written: nothing stripped around it, called by name or from the system folders.
    const direct = depth === 0 && argv.length === words.length && argv.every((a, i) => a === words[i]) &&
      (!argv[0].includes("/") || SYSTEM_BIN.test(argv[0]));
    argv[0] = path.basename(argv[0]);
    out.push({ argv, redirects, words, trusted, expands, globs, direct });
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
      // Back in a folder that may exist (the missing one may be created first: mkdir m &&
      // cat m/../link/x), so links after it are resolved again.
      current = path.dirname(current);
      missing = false;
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

// a{b,c}d → abd acd (one level at a time, at most 64 results). A range ({a..z}) or a list
// too long to spell out becomes a glob (*), so it still matches what it could make.
function braceExpand(word, depth = 0) {
  const range = /\{[^{}]*\.\.[^{}]*\}/.exec(word);
  if (range && depth <= 8) {
    return braceExpand(`${word.slice(0, range.index)}*${word.slice(range.index + range[0].length)}`, depth + 1);
  }
  const m = /\{([^{}]*,[^{}]*)\}/.exec(word);
  if (!m || depth > 8) {
    return [word];
  }
  const alts = m[1].split(",");
  if (alts.length > 16) {
    return braceExpand(`${word.slice(0, m.index)}*${word.slice(m.index + m[0].length)}`, depth + 1);
  }
  const out = [];
  for (const alt of alts) {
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

// Could the absolute path `abs` (globs allowed) be ~/secrets or something inside it? With a
// glob, the folders before it are resolved first (s/* with s a link to ~/secrets).
function inSecrets(abs, home) {
  const parts = lexical(abs);
  const at = parts.findIndex((c) => GLOB.test(c));
  const got = at === -1 ? parts : [...lexical(realPath(`/${parts.slice(0, at).join("/")}`)), ...parts.slice(at)];
  for (const secrets of secretsFolders(home)) {
    const want = lexical(secrets);
    if ([parts, got].some((g) => g.length >= want.length && want.every((c, i) => globMatches(g[i], c)))) {
      return true;
    }
  }
  if (at === -1) {
    const real = realPath(abs);
    return secretsFolders(home).some((s) => isInside(real, s));
  }
  return false;
}

// Is the absolute path ~/secrets or a folder that holds it (~, /home, /, /home/*)?
function holdsSecrets(abs, home) {
  if (GLOB.test(abs)) {
    const got = lexical(abs);
    return secretsFolders(home).some((s) => {
      const want = lexical(s);
      return got.length <= want.length && got.every((g, i) => globMatches(g, want[i]));
    });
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
  // A path stuck to a short option: -f/home/u/secrets/x, -f$HOME/secrets/x.
  const stuck = word.startsWith("-") ? word.search(/[/~$]/) : -1;
  if (stuck > 0) {
    values.push(word.slice(stuck));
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
  return at !== -1 && parts.slice(at + 1).some((c) => /^(config|config\.worktree|hooks|info)$/.test(c));
}

// --- Classification ---------------------------------------------------------------------

// git's own options that take a value (skipped to find the subcommand).
const GIT_GLOBAL_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--exec-path", "--super-prefix"]);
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

// The subcommand of a git line, past git's own options: { name, args }.
function gitSubcommand(argv) {
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (GIT_GLOBAL_VALUE.has(a)) {
      i += 1;
      continue;
    }
    if (a.startsWith("-")) {
      continue;
    }
    return { name: a, args: argv.slice(i + 1) };
  }
  return { name: null, args: [] };
}

// Literal mentions of ~/secrets anywhere in a line (a last net for what parsing misses).
function mentionsSecrets(token, home) {
  const value = String(token);
  const forms = [`${home}/secrets`, "~/secrets", "$HOME/secrets", "${HOME}/secrets"];
  return forms.some((f) => {
    const at = value.indexOf(f);
    return at !== -1 && (at + f.length === value.length || !/[A-Za-z0-9_.-]/.test(value[at + f.length])) &&
      (at === 0 || !/[/.]/.test(value[at - 1])); // also stuck to an option: -f$HOME/secrets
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
      /^-X(?!(get)?$)/i.test(w) ||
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

// --- Read-only commands: an allowlist -----------------------------------------------------
//
// A command passes on its own only if all of it is known: a tool from this list, called by
// its name as written (no wrapper, assignment, shell or path around it, except the system
// folders), with options from its list spelled in full (GNU tools also take abbreviations
// and grouped letters: anything not listed goes to Claude), and words with no variables,
// globs, braces or substitutions. agy reads and searches files with its own tools, which
// need no command at all.

const NUM = /^\d+$/;
const SIGNED = /^[+-]?\d+$/;
const ANY = /^[\s\S]*$/;
// git formats: %G… asks gpg to check signatures, and gpg is a program of its own. A name that
// is not one of git's own formats is an alias from the configuration (pretty.<name>), which may
// hold a %G of its own; a value with a "%" is always a format, never an alias.
const BUILTIN_FORMAT = /^(oneline|short|medium|full|fuller|reference|email|raw|mboxrd)$/;
const FORMAT = { test: (v) => !v.includes("%G") && (BUILTIN_FORMAT.test(v) || v.includes("%") || /^t?format:/.test(v)) };
const SED_PRINT = /^(\d+|\$)(,(\d+|\$))?p$/;
const count = (min, max = Infinity) => (words) => words.length >= min && words.length <= max;

// spec: flags (exact options), letters (one-letter options that may be grouped, as in -la),
// values (options with a value: "-n" takes the next word or an attached one, -n5; "--lines="
// the text after "="; each with the test its value must pass), digits (-5), positionals (a
// test on the other words).
// Reads the words once, the way the program does: returns null if one is not allowed, or
// { used, words }: `used` the options that take effect (a flag, a letter as "-x", a value's
// key as "-S" or "--grep="), `words` the other words. A word eaten as a value is in neither:
// in `git log -S --no-textconv` the --no-textconv is what -S looks for, not an option.
export function parseOptions(args, spec) {
  const words = [];
  const used = [];
  const values = spec.values ?? {};
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--") {
      words.push(...args.slice(i + 1));
      break;
    }
    if (!a.startsWith("-") || a === "-") {
      words.push(a);
      continue;
    }
    if (spec.flags?.includes(a) || (spec.digits && /^-\d+$/.test(a))) {
      used.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq !== -1) {
      const key = a.slice(0, eq + 1);
      if (Object.hasOwn(values, key) && values[key].test(a.slice(eq + 1))) {
        used.push(key);
        continue;
      }
      return null;
    }
    if (Object.hasOwn(values, a)) {
      if (i + 1 >= args.length || !values[a].test(args[i + 1])) {
        return null;
      }
      used.push(a);
      i += 1;
      continue;
    }
    if (!a.startsWith("--")) {
      const short = a.slice(0, 2);
      if (a.length > 2 && Object.hasOwn(values, short)) {
        if (values[short].test(a.slice(2))) {
          used.push(short);
          continue;
        }
        return null;
      }
      if (spec.letters && [...a.slice(1)].every((ch) => spec.letters.includes(ch))) {
        used.push(...[...a.slice(1)].map((ch) => `-${ch}`));
        continue;
      }
    }
    return null;
  }
  return { used, words };
}

export function optionsAre(args, spec) {
  const parsed = parseOptions(args, spec);
  return parsed !== null && (spec.positionals ? spec.positionals(parsed.words) : true);
}

const GIT_DIFF_FLAGS = [
  "-p", "--patch", "-s", "--no-patch", "--stat", "--numstat", "--shortstat", "--name-only", "--name-status", "--summary",
  "--compact-summary", "--raw", "--word-diff", "--color=never", "--no-color", "--minimal", "--patience", "--histogram",
  "-w", "--ignore-all-space", "-b", "--ignore-space-change", "--ignore-blank-lines", "--no-ext-diff", "--no-textconv",
  "--no-renames", "-M", "--find-renames", "-R", "-z", "--abbrev", "--full-index", "--check"
];
const GIT_DIFF_VALUES = {
  "-U": NUM, "--unified=": NUM, "--stat=": /^\d+(,\d+){0,2}$/, "--diff-filter=": /^[ACDMRTUXBacdmrtuxb*]+$/,
  "--word-diff=": /^(color|plain|porcelain|none)$/, "--abbrev=": NUM
};
const GIT_LOG_FLAGS = [
  ...GIT_DIFF_FLAGS, "--oneline", "--graph", "--decorate", "--no-decorate", "--all", "--branches", "--tags", "--remotes",
  "--reverse", "--no-merges", "--merges", "--first-parent", "--follow", "--abbrev-commit", "--no-abbrev-commit",
  "--date-order", "--topo-order", "--author-date-order", "--left-right", "--cherry-pick", "--source", "--full-history",
  "--no-walk", "--boundary", "-i", "--regexp-ignore-case", "--all-match", "--invert-grep"
];
const GIT_LOG_VALUES = {
  ...GIT_DIFF_VALUES, "-n": NUM, "--max-count=": NUM, "--skip=": NUM, "--format=": FORMAT, "--pretty=": FORMAT,
  "--date=": ANY, "--since=": ANY, "--until=": ANY, "--after=": ANY, "--before=": ANY, "--author=": ANY,
  "--committer=": ANY, "--grep=": ANY, "-S": ANY, "-G": ANY, "--decorate=": /^(short|full|auto|no)$/
};
const UNTRACKED = /^(no|normal|all)$/;
const GIT_READ_ONLY = {
  status: {
    letters: "sbzv",
    flags: ["-u", "--short", "--branch", "--porcelain", "--long", "--verbose", "--ignored", "--ahead-behind", "--no-ahead-behind", "--show-stash", "--no-renames"],
    values: { "--porcelain=": /^v[12]$/, "-u": UNTRACKED, "--untracked-files=": UNTRACKED, "--ignored=": /^(traditional|matching|no)$/ }
  },
  diff: { flags: [...GIT_DIFF_FLAGS, "--cached", "--staged", "--merge-base", "--exit-code", "--quiet"], values: GIT_DIFF_VALUES },
  log: { flags: GIT_LOG_FLAGS, digits: true, values: GIT_LOG_VALUES },
  show: { flags: GIT_LOG_FLAGS, digits: true, values: GIT_LOG_VALUES },
  blame: {
    letters: "wMCeslftnc",
    flags: ["--porcelain", "--line-porcelain", "--root", "--show-name", "--show-number", "--show-email", "--no-textconv"],
    values: { "-L": ANY, "--date=": ANY }
  },
  "ls-files": {
    letters: "cdmosuz",
    flags: ["--cached", "--deleted", "--modified", "--others", "--stage", "--unmerged", "--exclude-standard", "--error-unmatch", "--full-name", "--directory", "--no-empty-directory"]
  },
  "rev-parse": {
    flags: ["--show-toplevel", "--abbrev-ref", "--short", "--verify", "--quiet", "-q", "--is-inside-work-tree", "--is-inside-git-dir",
      "--is-bare-repository", "--show-prefix", "--show-cdup", "--git-dir", "--absolute-git-dir", "--git-common-dir", "--symbolic-full-name"],
    values: { "--short=": NUM }
  },
  grep: {
    letters: "nivwclLhHEFIo",
    flags: ["--cached", "--line-number", "--ignore-case", "--invert-match", "--word-regexp", "--count", "--files-with-matches",
      "--files-without-match", "--extended-regexp", "--fixed-strings", "--basic-regexp", "-P", "--perl-regexp", "--all-match",
      "--heading", "--break", "--color=never", "--no-color", "--full-name", "-q", "--quiet"],
    values: { "-e": ANY, "-A": NUM, "-B": NUM, "-C": NUM, "-m": NUM, "--max-count=": NUM, "--context=": NUM }
  },
  branch: { letters: "arv", flags: ["--all", "--remotes", "--verbose", "--show-current", "--no-color", "--color=never"], positionals: count(0, 0) },
  describe: { flags: ["--tags", "--always", "--long", "--all", "--exact-match", "--first-parent", "--contains"], values: { "--abbrev=": NUM, "--match=": ANY } },
  "merge-base": { flags: ["--is-ancestor", "--all"], positionals: count(1) },
  "rev-list": { flags: ["--count", "--all", "--no-merges", "--first-parent", "--reverse", "--left-right"], digits: true, values: { "-n": NUM, "--max-count=": NUM, "--since=": ANY, "--until=": ANY } }
};

// diff, show, log with a diff and blame may run programs from git's configuration: an
// external diff, or a textconv filter that a .gitattributes in the work tree can switch on.
// They pass on their own only with both switched off by options that take effect: not after
// "--", and not as the value of another option (`-S --no-textconv`).
const SAFE_DIFF = ["--no-ext-diff", "--no-textconv"];
const DIFF_VALUE_KEYS = Object.keys(GIT_DIFF_VALUES);
function showsDiff(used) {
  return used.some((u) => u === "--follow" || u === "-S" || u === "-G" || GIT_DIFF_FLAGS.includes(u) || DIFF_VALUE_KEYS.includes(u));
}
function diffIsSafe(sub, used) {
  const needs = sub === "diff" || sub === "show" || (sub === "log" && showsDiff(used)) ? SAFE_DIFF : sub === "blame" ? ["--no-textconv"] : [];
  return needs.every((f) => used.includes(f));
}

// git's own options before the subcommand: only these (no -C, -c, --git-dir, --work-tree,
// --exec-path…). remote, tag and stash only list.
function gitIsReadOnly(args) {
  let i = 0;
  while (i < args.length && ["--no-pager", "-P", "--no-optional-locks"].includes(args[i])) {
    i += 1;
  }
  const [sub, ...rest] = args.slice(i);
  switch (sub) {
    case undefined:
      return false;
    case "--version":
      return rest.length === 0;
    case "remote":
      return rest.length === 0 || (rest.length === 1 && ["-v", "--verbose"].includes(rest[0]));
    case "tag":
      return rest.length === 0 || (["-l", "--list"].includes(rest[0]) && rest.length <= 2 && !String(rest[1] ?? "").startsWith("-"));
    case "stash":
      return rest.length === 1 && rest[0] === "list";
    default: {
      const spec = GIT_READ_ONLY[sub];
      const parsed = Object.hasOwn(GIT_READ_ONLY, sub) ? parseOptions(rest, spec) : null;
      return parsed !== null && (!spec.positionals || spec.positionals(parsed.words)) && diffIsSafe(sub, parsed.used);
    }
  }
}

const GREP = {
  letters: "nivcwxoqlLhHsEF",
  flags: ["--color=never", "--line-number", "--ignore-case", "--invert-match", "--count", "--word-regexp", "--line-regexp", "--fixed-strings",
    "--extended-regexp", "--files-with-matches", "--files-without-match", "--no-filename", "--with-filename", "--only-matching", "--quiet",
    "--no-messages"],
  values: { "-e": ANY, "-m": NUM, "-A": NUM, "-B": NUM, "-C": NUM, "--max-count=": NUM, "--regexp=": ANY }
};
const LINES = { letters: "qvz", digits: true, values: { "-n": SIGNED, "-c": SIGNED, "--lines=": SIGNED, "--bytes=": SIGNED } };
const SUMS = { letters: "btz" };

const READ_ONLY_TOOLS = {
  ls: (a) => optionsAre(a, {
    letters: "1aAlhtrSdFipsxgonG",
    flags: ["--all", "--almost-all", "--human-readable", "--reverse", "--directory", "--classify", "--inode", "--size", "--color=never",
      "--group-directories-first", "--full-time", "--no-group"]
  }),
  cat: (a) => optionsAre(a, { letters: "nbAsETv" }),
  head: (a) => optionsAre(a, LINES),
  tail: (a) => optionsAre(a, LINES),
  wc: (a) => optionsAre(a, { letters: "lwcmL", flags: ["--lines", "--words", "--bytes", "--chars"] }),
  tac: (a) => optionsAre(a, {}),
  rev: (a) => optionsAre(a, {}),
  pwd: (a) => optionsAre(a, { letters: "LP", positionals: count(0, 0) }),
  echo: () => true,
  true: (a) => a.length === 0,
  basename: (a) => optionsAre(a, { letters: "az", values: { "-s": ANY } }),
  dirname: (a) => optionsAre(a, { letters: "z" }),
  realpath: (a) => optionsAre(a, { letters: "emqsz", flags: ["--no-symlinks"] }),
  readlink: (a) => optionsAre(a, { letters: "femnqsvz" }),
  uname: (a) => optionsAre(a, { letters: "asnrvmpio", positionals: count(0, 0) }),
  whoami: (a) => a.length === 0,
  id: (a) => optionsAre(a, { letters: "ugGnr", positionals: count(0, 1) }),
  date: (a) => optionsAre(a, { letters: "uR", flags: ["--utc", "--rfc-email"], positionals: (w) => w.every((x) => x.startsWith("+")) }),
  which: (a) => optionsAre(a, { letters: "a" }),
  // Only `sed -n '<line>[,<line>]p' files`: printing a range of lines.
  sed: (a) => a.length >= 2 && a[0] === "-n" && SED_PRINT.test(a[1]) && a.slice(2).every((f) => !f.startsWith("-")),
  grep: (a) => optionsAre(a, GREP),
  egrep: (a) => optionsAre(a, GREP),
  fgrep: (a) => optionsAre(a, GREP),
  sort: (a) => optionsAre(a, { letters: "bdfghiMnrsuV", values: { "-k": ANY, "-t": ANY } }),
  uniq: (a) => optionsAre(a, { letters: "cdiu", values: { "-f": NUM, "-s": NUM, "-w": NUM }, positionals: count(0, 1) }),
  cut: (a) => optionsAre(a, { letters: "sz", values: { "-d": ANY, "-f": ANY, "-c": ANY, "-b": ANY } }),
  tr: (a) => optionsAre(a, { letters: "cCdst", positionals: count(1, 2) }),
  diff: (a) => optionsAre(a, { letters: "uqwbBiaNt", flags: ["--brief", "--color=never", "--text"], values: { "-U": NUM, "--unified=": NUM }, positionals: count(2, 2) }),
  cmp: (a) => optionsAre(a, { letters: "bls", positionals: count(2, 2) }),
  sha256sum: (a) => optionsAre(a, SUMS),
  sha1sum: (a) => optionsAre(a, SUMS),
  sha512sum: (a) => optionsAre(a, SUMS),
  md5sum: (a) => optionsAre(a, SUMS),
  git: gitIsReadOnly
};

function writesFile(redirects) {
  return redirects.some(({ op, target }) => op.includes(">") && !SAFE_SINKS.has(target));
}

// Searches that walk folders: in a folder that holds ~/secrets they read it.
function recursiveReader(argv) {
  const [cmd, ...rest] = argv;
  if (["rg", "ag", "ack", "fd", "fdfind", "find", "tree", "du"].includes(cmd)) {
    return true;
  }
  if (["grep", "egrep", "fgrep", "zgrep"].includes(cmd)) {
    return rest.some((a, i) => /^-[a-zA-Z]*[rR]/.test(a) || /^--(recursive|dereference-recursive|directories=recurse)$/.test(a) || (a === "-d" && rest[i + 1] === "recurse"));
  }
  if (cmd === "diff") {
    return rest.some((a) => /^-[a-zA-Z]*r/.test(a) || a === "--recursive");
  }
  if (cmd === "git") {
    const { name, args } = gitSubcommand(argv);
    return name === "grep" && args.some((a) => /^--(no-index|untracked)$/.test(a));
  }
  return false;
}

function isReadOnly({ argv, redirects, trusted, expands, globs, direct }) {
  if (!direct || !trusted || expands || globs || writesFile(redirects)) {
    return false;
  }
  return Object.hasOwn(READ_ONLY_TOOLS, argv[0]) && READ_ONLY_TOOLS[argv[0]](argv.slice(1));
}

// git commands that read the work tree, and so run the clean filters that a .gitattributes
// (also .git/info/attributes or core.attributesFile, which GIT_ATTR_SOURCE does not hide) asks
// for: git status, diff, blame, and ls-files when it compares files (-m, -d).
function readsWorkTree(argv) {
  if (argv[0] !== "git") {
    return false;
  }
  const { name, args } = gitSubcommand(argv);
  if (["status", "diff", "blame"].includes(name)) {
    return true;
  }
  if (name === "ls-files") {
    const parsed = parseOptions(args, GIT_READ_ONLY["ls-files"]);
    return parsed === null || parsed.used.some((u) => ["-m", "-d", "--modified", "--deleted"].includes(u));
  }
  return false;
}

// Classifies a whole command line: { kind: "forbidden"|"read-only"|"command", reason, workTree }.
// workTree: a read-only git command reads the work tree (see readsWorkTree).
// `cwd`: the folder the line runs in (null when unknown), to resolve its relative paths.
export function classifyCommand(line, { home = os.homedir(), cwd = null } = {}) {
  const { commands, opaque } = simpleCommands(line);
  const forbidden = (reason) => ({ kind: "forbidden", reason });
  const SECRETS = "~/secrets is off limits.";
  // The folders a command may run in: a cd may or may not have run (a subshell, a branch, a
  // pipe), so each one adds a folder instead of replacing it. null: a folder we cannot know.
  let dirs = [cwd];
  for (const c of commands) {
    const why = forbiddenReason(c.argv, home);
    if (why) {
      return forbidden(why);
    }
    const targets = c.redirects.map((r) => r.target);
    if ([...c.words, ...targets].some((w) => dirs.some((dir) => wordInSecrets(w, { home, cwd: dir })))) {
      return forbidden(SECRETS);
    }
    if (recursiveReader(c.argv)) {
      const places = c.argv.slice(1).filter((a) => !a.startsWith("-")).map((a) => expandHome(a, home));
      const absolute = places.flatMap((a) => (a.startsWith("/") ? [a] : dirs.filter(Boolean).map((dir) => `${dir}/${a}`)));
      if (absolute.some((a) => holdsSecrets(a, home)) || dirs.some((dir) => dir && holdsSecrets(dir, home))) {
        return forbidden(`${SECRETS} Search inside the project, not in a folder that holds ~/secrets.`);
      }
    }
    const writes = c.redirects.filter((r) => r.op.includes(">")).map((r) => r.target);
    if (writes.some(gitInternal) || (!isReadOnly(c) && c.words.some((w) => gitInternal(w) || gitInternal(expandHome(w, home))))) {
      return forbidden("Editing git's own config, hooks or attributes (.git/config, .git/hooks, .git/info) is not done in a delegated job.");
    }
    if (c.argv[0] === "cd" || c.argv[0] === "pushd") {
      const target = c.argv.slice(1).find((a) => !a.startsWith("-") || a === "-");
      let next;
      if (target === undefined) {
        next = [home];
      } else if (target === "-" || c.expands || c.globs || GLOB.test(target)) {
        next = [null];
      } else {
        const v = expandHome(target, home);
        next = dirs.map((dir) => (v.startsWith("/") ? realPath(v) : dir ? realPath(v, { cwd: dir }) : null));
      }
      dirs = [...new Set([...dirs, ...next])];
    } else if (c.argv[0] === "popd") {
      dirs = [...new Set([...dirs, null])];
    }
  }
  if (mentionsSecrets(line, home)) {
    return forbidden(SECRETS);
  }
  if (!opaque && commands.length && commands.every(isReadOnly)) {
    return { kind: "read-only", reason: "read-only command", workTree: commands.some((c) => readsWorkTree(c.argv)) };
  }
  return {
    kind: "command",
    reason: opaque ? "the line hides part of itself ($(…), backticks, eval or unusual quoting)" : "a command outside the read-only list"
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
    if (c.kind === "read-only" && approve === "read-only" && c.workTree) {
      return {
        action: "deny",
        reason: readOnlyJob("git status, diff, blame and ls-files -m read the work tree and may run the project's filters; the diff to review is in your brief, and git log and git show read the history"),
        category: "command"
      };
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
        reason: "Editing git's own config, hooks or attributes (.git/config, .git/hooks, .git/info) is not done in a delegated job: use git commands, or note it in your report.",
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
