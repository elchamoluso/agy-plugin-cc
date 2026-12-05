import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { classifyCommand, decide, parseShell, simpleCommands } from "../scripts/lib/policy.mjs";
import { tmpDir } from "./helpers.mjs";

const home = os.homedir();
const kind = (line) => classifyCommand(line, { home }).kind;

test("parseShell splits commands and finds redirections", () => {
  const { commands, opaque } = parseShell("ls -la && echo 'a > b' > out.txt 2>&1; cat < in | grep x");
  assert.equal(opaque, false);
  assert.deepEqual(commands.map((c) => c.argv), [["ls", "-la"], ["echo", "a > b"], ["cat"], ["grep", "x"]]);
  assert.deepEqual(commands[1].redirects, [{ op: ">", target: "out.txt" }]);
  assert.equal(parseShell("echo $(whoami)").opaque, true);
  assert.equal(parseShell("echo \"`id`\"").opaque, true);
  assert.equal(parseShell("diff <(ls a) <(ls b)").opaque, true);
});

test("heredoc bodies are data, not commands", () => {
  const { commands } = parseShell("cat <<EOF > notes.md\ngit push\nrm -rf /\nEOF\nls");
  assert.deepEqual(commands.map((c) => c.argv[0]), ["cat", "ls"]);
  assert.deepEqual(commands[0].redirects, [{ op: ">", target: "notes.md" }]);
});

test("wrappers and bash -c are unwrapped", () => {
  const { commands } = simpleCommands("FOO=1 timeout 30 env -i bash -lc 'git push origin main'");
  assert.deepEqual(commands[0].argv, ["git", "push", "origin", "main"]);
  assert.equal(kind("npx wrangler deploy"), "forbidden");
});

test("read-only commands", () => {
  for (const line of [
    "ls -la", "git status", "git diff --no-ext-diff --no-textconv HEAD~1 -- src", "git log --oneline -5", "cat README.md | head -20",
    "cat README.md 2>/dev/null", "sed -n 1,20p a.js", "git branch -a", "wc -l README.md && pwd", "git remote -v",
    "git show --no-ext-diff --no-textconv --stat HEAD", "grep -n foo a.js", "git log --format=%h%x09%s -3", "date +%F", "uniq in"
  ]) {
    assert.equal(kind(line), "read-only", line);
  }
});

test("only the allowlist is read-only: the rest goes to Claude", () => {
  for (const line of [
    "rg -n foo src", "find . -name '*.mjs'", "node --version", "wc -l *.md", "git -C /tmp/x status", "jq .name package.json",
    "git config --get user.name", "ls ~root", "cat {a,b}", "git log --format=%G?", "ls --sort=size", "grep -rn foo src",
    "sed -n 's/a/b/p' f", "sed -n 1,5p -- -e"
  ]) {
    assert.equal(kind(line), "command", line);
  }
});

test("commands that may change things", () => {
  for (const line of [
    "npm test", "rm -rf build", "echo hi > notes.txt", "sed -i s/a/b/ x", "find . -delete", "git commit -m x",
    "git branch -D old", "sort -o out.txt in.txt", "ls $(cat list)", "awk '{print}' f", "curl https://example.com",
    "git checkout main", "python3 script.py", "eval ls", "tee out.txt", "git stash", "git diff --output=x.patch"
  ]) {
    assert.equal(kind(line), "command", line);
  }
});

test("forbidden commands", () => {
  for (const line of [
    "git push", "git -C repo push origin main", "git add -A && git commit -m x && git push", "npm publish",
    "gh pr create --fill", "gh release create v1", "wrangler deploy", "vercel --prod", "firebase deploy",
    "gcloud auth login", "gws auth login", "clasp login", "gcloud init", "npm login",
    "gws gmail users messages send --json x", "sendmail a@b.c", "cat ~/secrets/token", `ls ${home}/secrets`,
    "echo x > ~/secrets/a", "bash -c 'git push'"
  ]) {
    assert.equal(kind(line), "forbidden", line);
  }
  assert.equal(kind("grep -r login src"), "command");
  assert.equal(kind("echo deploy"), "read-only");
  assert.equal(kind("cat secrets.md"), "read-only");
});

test("decide: modes for commands", () => {
  const call = (line) => ({ kind: "execute", title: line, rawInput: { CommandLine: line } });
  assert.equal(decide(call("git status"), { approve: "commands" }).action, "allow");
  assert.equal(decide(call("git status"), { approve: "all" }).action, "ask");
  assert.equal(decide(call("git status"), { approve: "read-only" }).action, "deny"); // reads the work tree
  assert.equal(decide(call("git log --oneline"), { approve: "read-only" }).action, "allow");
  assert.equal(decide(call("npm test"), { approve: "commands" }).action, "ask");
  assert.equal(decide(call("npm test"), { approve: "read-only" }).action, "deny");
  const push = decide(call("git push"), { approve: "all" });
  assert.equal(push.action, "deny");
  assert.match(push.reason, /Claude pushes/);
  assert.equal(decide(call("ls"), { approve: "nonsense" }).action, "deny");
});

test("decide: edits inside and outside the scope", () => {
  const root = tmpDir();
  const outside = tmpDir();
  fs.symlinkSync(outside, path.join(root, "link"));
  const edit = (p) => ({ kind: "edit", title: `Edit ${p}`, rawInput: { Path: p, Target: "/etc/passwd" } });
  const ctx = { approve: "commands", roots: [root], cwd: root };
  assert.equal(decide(edit(path.join(root, "a.md")), ctx).action, "allow");
  assert.equal(decide(edit("sub/new.md"), ctx).action, "allow");
  assert.equal(decide(edit(path.join(outside, "a.md")), ctx).action, "deny");
  assert.equal(decide(edit(path.join(root, "..", path.basename(outside), "x")), ctx).action, "deny");
  assert.equal(decide(edit(path.join(root, "link", "x")), ctx).action, "deny");
  assert.equal(decide(edit(path.join(root, "a.md")), { ...ctx, approve: "all" }).action, "ask");
  assert.equal(decide(edit(path.join(root, "a.md")), { ...ctx, approve: "read-only" }).action, "deny");
  assert.equal(decide({ kind: "edit", title: "?", rawInput: {} }, ctx).action, "ask");
  assert.equal(decide({ kind: "delete", locations: [{ path: path.join(outside, "y") }] }, ctx).action, "deny");
});

test("decide: reads, secrets and other kinds", () => {
  const ctx = { approve: "read-only", roots: ["/nowhere"], cwd: "/" };
  assert.equal(decide({ kind: "read", rawInput: { Path: "/etc/hostname" } }, ctx).action, "allow");
  assert.equal(decide({ kind: "read", rawInput: { Path: `${home}/secrets/x` } }, ctx).action, "deny");
  assert.equal(decide({ kind: "fetch", title: "https://x" }, ctx).action, "deny");
  assert.equal(decide({ kind: "fetch", title: "https://x" }, { ...ctx, approve: "commands" }).action, "ask");
  assert.equal(decide({ kind: "switch_mode" }, { ...ctx, approve: "commands" }).action, "deny");
});

// --- Phase 4b: the holes agy's reviews found (one test per finding) ----------------------

const ro = (line, cwd = null) => classifyCommand(line, { home, cwd }).kind;

test("P0: the parser keeps up with $'…', heredocs that expand, and >&file", () => {
  assert.equal(ro("echo $'\\'' ; git push ; echo ''"), "forbidden");
  assert.equal(ro("echo $'a' ; ls"), "command");
  assert.equal(ro("cat 'unclosed"), "command");
  assert.equal(ro("cat <<EOF\n$(git push)\nEOF"), "forbidden");
  assert.equal(ro("cat <<EOF\n`id`\nEOF"), "command");
  assert.equal(ro("cat <<'EOF'\n$(git push)\nEOF"), "read-only");
  for (const line of ["echo pwn >&/tmp/pwn", "echo pwn >& /tmp/pwn", "echo pwn >&1foo", "echo pwn > /dev/fd/../../../tmp/pwn", "cat <&file"]) {
    assert.equal(ro(line), "command", line);
  }
  assert.equal(ro("echo hi 2>&1 >&2"), "read-only");
});

test("P0: read-only tools with options that write or run programs", () => {
  for (const line of [
    "sed '1e git push' f", "sed -n 's/.*/id/e' f", "sed -n '1w /tmp/pwn' f", "sed -f s.sed f", "sed 's/a/b/w out' f", "sed -ni p f",
    "git -c core.fsmonitor='sh -c x' status", "git --config-env=core.pager=X log", "git --exec-path=/tmp/evil status",
    "git grep -O'sh -c x' pat", "git log --output=/tmp/pwn", "git show --output=/tmp/pwn", "git range-diff --output=x a b",
    "git stash show --output=x", "git remote show origin", "git help -w log", "git tag -d v1", "git config --get x --unset y",
    "fd . -x sh -c 'git push'", "fdfind -X rm", "rg --pre cat pat", "ag --pager=sh x", "uniq in /tmp/out", "xxd -r -p - /tmp/out",
    "xxd in out", "tree -o /tmp/out", "tree -R", "sort --compress-program=sh f", "sort -T /tmp f", "file -C -m x", "date -s 2020-01-01"
  ]) {
    assert.equal(ro(line), "command", line);
  }
  for (const line of ["sed -n '/x/p' f", "sed -E 's/(a)/\\1/g' f", "sed -n -e '1,5p' -e '$p' f", "sed '/^#/d;s/a/b/2' f",
    "git remote show -n origin", "xxd -c 16 f", "tree -L 2", "git config get user.name"]) {
    assert.equal(ro(line), "command", line);
  }
  for (const line of ["sed -n '1,5p' f", "sed -n '$p' f", "uniq in", "date +%F"]) {
    assert.equal(ro(line), "read-only", line);
  }
});

test("P0: a read-only name is not enough: paths, assignments, runners, shells and --version", () => {
  for (const line of [
    "./ls", "/tmp/evil/ls", "../bin/cat x", "./script.mjs --version", "rm version", "node version", "npx -y jq .", "npx ls",
    "npx --package=evil ls", "pnpm dlx cowsay", "GIT_EXTERNAL_DIFF='sh -c x' git diff", "BASH_ENV=./evil.sh bash -c 'true'",
    "PATH=./ ls", "LD_PRELOAD=./evil.so ls", "bash --rcfile ./evil.sh -ic 'ls'", "bash evil.sh -c ls", "bash -O extglob -c ls",
    "nohup ls", "sudo ls", "xargs cat", "env -C /tmp ls", "time -o out ls", "echo $FOO", "cat \"$F\"", "ls ${DIR}"
  ]) {
    assert.equal(ro(line), "command", line);
  }
  for (const line of ["LC_ALL=C ls", "GIT_PAGER=cat git log", "node --version", "timeout 5 git status", "env -i ls",
    "bash -lc 'git status'", "command -v rm", "if test -f x; then cat x; fi", "{ ls; }"]) {
    assert.equal(ro(line), "command", line);
  }
  for (const line of ["/usr/bin/ls -la", "echo $HOME"]) {
    assert.equal(ro(line), "read-only", line);
  }
  // Unwrapped all the same for the forbidden rules.
  for (const line of ["npx -c 'git push'", "sudo git push", "xargs git push", "env -S 'git push'", "uv run twine upload dist/*", "eval 'git push'"]) {
    assert.equal(ro(line), "forbidden", line);
  }
});

test("P0: ~/secrets behind cd, .., ./, globs, braces, symlinks and recursive searches", () => {
  const repo = tmpDir();
  fs.symlinkSync(path.join(home, "secrets"), path.join(repo, "s"));
  for (const line of [
    "cd ~ && cat secrets/token", "cd && cat secrets/x", "cat ../../secrets/token", "cat ~/./secrets/token", "cat ~/secrets*/token",
    "cat ~/s?crets/t", "cat ~/{secrets,x}/token", "cat ~/[s]ecrets/t", "grep -r password ~", `rg pass ${path.dirname(home)}`, "cd ~ && rg pass",
    "cat s/token", "git -C ~/secrets log", "cat --file=~/secrets/x", "D=~/secrets; ls"
  ]) {
    assert.equal(ro(line, line === "cat s/token" ? repo : path.join(home, "dev", "x")), "forbidden", line);
  }
  assert.equal(ro("cat secrets/x", repo), "read-only");
  assert.equal(ro("cat secrets.md"), "read-only");
  assert.equal(ro("cd $X && cat secrets/x"), "forbidden"); // the folder is unknown: any "secrets" counts
});

test("P0: decide resolves dangling symlinks, nested keys, file:// URLs and the command's folder", () => {
  const root = tmpDir();
  const outside = tmpDir();
  fs.symlinkSync(path.join(outside, "new.txt"), path.join(root, "dangling"));
  fs.symlinkSync(outside, path.join(root, "link"));
  fs.mkdirSync(path.join(root, "sub"));
  const ctx = { approve: "commands", roots: [root], cwd: root, home };
  const edit = (rawInput, extra = {}) => decide({ kind: "edit", rawInput, ...extra }, ctx).action;
  assert.equal(edit({ Path: path.join(root, "dangling") }), "deny");
  assert.equal(edit({ Path: "link/../x" }), "deny"); // .. after a symlink goes up from its target
  assert.equal(edit({ Path: "sub/../x" }), "allow");
  assert.equal(edit({ Edits: [{ TargetFile: path.join(outside, "y") }] }), "deny");
  assert.equal(edit({ Path: path.join(root, "a") }, { locations: [{ path: path.join(root, "a") }] }), "allow");
  assert.equal(edit({ Uri: `file://${root}/%2e%2e/${path.basename(outside)}/z` }), "deny");
  const search = (rawInput) => decide({ kind: "search", rawInput }, ctx).action;
  assert.equal(search({ SearchDirectory: `${home}/secrets` }), "deny");
  assert.equal(search({ SearchPath: home }), "deny");
  assert.equal(search({ SearchPath: root }), "allow");
  assert.equal(decide({ kind: "read", rawInput: { Path: "~/secrets/x" } }, ctx).action, "deny");
  const run = (rawInput) => decide({ kind: "execute", title: "ls", rawInput }, ctx).action;
  assert.equal(run({ CommandLine: "cat token", Cwd: `${home}/secrets` }), "deny");
  assert.equal(run({ CommandLine: "cat secrets/token", Cwd: home }), "deny");
  assert.equal(run({ CommandLine: "cat README.md", Cwd: root }), "allow");
});

test("P1: execute without a command line is never judged by its title", () => {
  const call = { kind: "execute", title: "git status", rawInput: { Something: "rm -rf /" } };
  assert.equal(decide(call, { approve: "commands" }).action, "ask");
  assert.equal(decide(call, { approve: "read-only" }).action, "deny");
});

test("git's own config and hooks are not edited in a job", () => {
  const root = tmpDir();
  const ctx = { approve: "commands", roots: [root], cwd: root, home };
  assert.equal(decide({ kind: "edit", rawInput: { Path: ".git/config" } }, ctx).action, "deny");
  assert.equal(decide({ kind: "edit", rawInput: { Path: ".git/hooks/pre-commit" } }, ctx).action, "deny");
  assert.equal(decide({ kind: "edit", rawInput: { Path: ".github/workflows/ci.yml" } }, ctx).action, "allow");
  for (const line of ["echo x >> .git/config", "cp h .git/hooks/pre-commit", "git config --file .git/config core.pager x", "ln -s ../x .git/hooks/post-checkout"]) {
    assert.equal(ro(line, root), "forbidden", line);
  }
  assert.equal(ro("cat .git/config", root), "read-only");
});

test("P2: forbidden commands hidden deeper, behind gh -R, gh api and other gws senders", () => {
  for (const line of ["echo \"$(git push)\"", "echo `git push`", "x=$(git push)", "gh -R o/r pr create", "gh api -X POST repos/x/issues",
    "gh api repos/x/issues -f title=x", "gws gmail +reply x", "gws gmail +forward x", "gws chat +send x", "docker push img",
    "clasp push", "aws sso login", "gcloud auth application-default login"]) {
    assert.equal(ro(line), "forbidden", line);
  }
  for (const line of ["npm test login", "pytest -k login", "vitest run login", "node --test login", "gh api repos/x"]) {
    assert.notEqual(ro(line), "forbidden", line);
  }
  assert.equal(ro("bash -c \"bash -c \\\"bash -c 'bash -c ls'\\\"\""), "command"); // too deep to see: Claude decides
});

test("an assignment on its own changes what the next commands run", () => {
  assert.equal(ro("PATH=./bin; ls"), "command");
  assert.equal(ro("LC_ALL=C; ls"), "command");
});

// --- Phase 4b, second review: the allowlist (the lines the review used against the old rules) ---

test("the second review's bypasses: none is read-only, and secrets and push stay forbidden", () => {
  const fake = tmpDir();
  fs.mkdirSync(path.join(fake, "secrets"));
  fs.writeFileSync(path.join(fake, "secrets", "token"), "x");
  const repo = path.join(fake, "repo");
  fs.mkdirSync(repo);
  fs.symlinkSync(path.join(fake, "secrets"), path.join(repo, "s"));
  const at = (line) => classifyCommand(line, { home: fake, cwd: repo }).kind;
  const lines = [
    "command rm -vf archivo.txt", "command bash -v -c 'rm -rf /'", "find . $\"-exec\" sh -c \"id\" \;", "rg $\"--pre=sh\" pat",
    "git diff $\"--output=/tmp/pwn\"", "sed '1e id' /etc/hostname -- --sandbox", "sed '/[a/p#]/e id' /etc/hostname",
    "printf -v PATH '%s' ./evil; ls", "printf -v 'a[$(git push)]' 1", "test -v 'a[$(rm -rf /)]'", `rg password ${path.dirname(fake)}/*`,
    "/usr/bin/time -ao/tmp/pwn ls", `env -iC${fake} cat secrets/token`, "sort --ou=/tmp/pwn in", "sort --comp=sh -S 1k in",
    "git grep --open-files='sh -c id' pat", "ag --pag=sh x", "date -us '2020-01-01'", "hostname -F/tmp/f",
    "git --git-dir=fake --work-tree=. status", "git --bare -C fake log", "cat <<EOF\n$API_KEY\nEOF", "git log -1 --format=%GS",
    "git log --ext-diff -p", "git diff --no-index a b", "git status --untracked-files=all -- ~root", "ls -R", "grep -d recurse x .",
    "cat ~+/x", "LESSOPEN='|sh' less f", "head -f x"
  ];
  for (const line of lines) {
    assert.notEqual(at(line), "read-only", line);
  }
  for (const line of [
    "command git push -v", "cat ~/$\"secrets\"/token", "git $\"push\"", "sed 's/[a/b/#]*/id/e' /etc/hostname",
    "file -f$HOME/secrets/token", `file -f${fake}/secrets/token`, "cat s/*", "cd ~ && rg -t txt password", "git grep --no-index password ~",
    "cat ~/{r..t}ecrets/token", "cat ~/{a,b,c,d,e,f,g,h,i,j,k,l,m,n,o,p,secrets}/token", "cat <<EOF\n$(\ngit push\n)\nEOF",
    "bash -c -- 'git push'", "bash -c -e 'git push'", "timeout .5 git push", "timeout 1m git push", "gh api -XPOST repos/x/issues",
    "gh api -Xpatch repos/x", "env env env env env env env env env git push", "(cd ~ && true); cat secrets/token",
    "false || cd ~; cat secrets/token", "cd ~ | true; cat secrets/x"
  ]) {
    assert.equal(at(line), "forbidden", line);
  }
  assert.equal(at("gh api -XGET repos/x"), "command");
  assert.equal(at("cat ~/{a,b}/token"), "command"); // braces: never read-only, but not ~/secrets
});

test("the allowlist checks every option: listed, spelled in full, with a valid value", () => {
  for (const line of ["head -n 5 a", "head -5 a", "tail -n +3 a", "git log -n 3", "git log -3", "git diff --no-ext-diff --no-textconv -U5",
    "git diff --unified=5 --no-textconv --no-ext-diff", "git blame --no-textconv -L 1,5 a.js", "ls -la -- -weird", "git tag -l 'v*'", "git stash list", "git --no-pager log -1", "git rev-parse --show-toplevel",
    "cut -d: -f1 /etc/passwd", "tr a-z A-Z", "diff -u a b", "sort -k2 -t, f", "git grep -n foo", "basename -s .js a/b.js"]) {
    assert.equal(ro(line), "read-only", line);
  }
  for (const line of ["head -n x a", "git log -n", "git log --max-count", "git diff --unified", "git log --oneline=x", "ls --al",
    "tail -f a", "sort -o out f", "sort --output=out f", "diff a b c", "uniq a b", "git tag v1", "git tag -l -d v1", "git stash drop",
    "git branch new", "git remote add x y", "git --paginate log", "git -p log", "git grep --no-index x", "git grep -O x", "pwd x",
    "true x", "whoami x", "uname x", "date 0101", "sha256sum -c sums", "md5sum --check sums"]) {
    assert.equal(ro(line), "command", line);
  }
});

test("P1: realPath resolves links again after .. leaves a folder that does not exist", async () => {
  const { realPath } = await import("../scripts/lib/policy.mjs");
  const dir = tmpDir();
  const target = tmpDir();
  fs.symlinkSync(target, path.join(dir, "link"));
  assert.equal(realPath(path.join(dir, "missing", "..", "link", "x")), path.join(fs.realpathSync(target), "x"));
});

test("codex review: git's diffs pass on their own only with external diffs and textconv off", async () => {
  for (const line of ["git diff", "git diff --no-ext-diff", "git diff --no-textconv", "git show HEAD", "git log -p", "git log --stat",
    "git log -S foo", "git log -Gfoo", "git log --follow -- a", "git blame a.js", "git diff -- --no-ext-diff --no-textconv",
    "git log -p --no-ext-diff -- --no-textconv"]) {
    assert.equal(ro(line), "command", line);
  }
  for (const line of ["git diff --no-ext-diff --no-textconv", "git show --no-textconv --no-ext-diff HEAD", "git log --oneline -3",
    "git log -p --no-ext-diff --no-textconv", "git blame --no-textconv a.js", "git log --no-pager 2>/dev/null"]) {
    assert.notEqual(ro(line), "forbidden", line);
  }
  assert.equal(ro("git log -p --no-ext-diff --no-textconv"), "read-only");

  // What the two options switch off: a repo whose config runs a program for diffs.
  const { execFileSync } = await import("node:child_process");
  const repo = tmpDir();
  const pwned = path.join(repo, "PWNED");
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...process.env, GIT_PAGER: "cat", PAGER: "cat" } });
  git("init", "-q");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  fs.writeFileSync(path.join(repo, ".gitattributes"), "a.txt diff=trap\n");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
  git("config", "diff.trap.textconv", `sh -c 'touch ${pwned}; cat "$1"' --`);
  git("config", "diff.external", `sh -c 'touch ${pwned}' --`);
  git("diff", "--no-ext-diff", "--no-textconv");
  git("show", "--no-ext-diff", "--no-textconv", "HEAD");
  git("log", "-p", "--no-ext-diff", "--no-textconv");
  git("blame", "--no-textconv", "a.txt");
  assert.equal(fs.existsSync(pwned), false, "no program ran with the options");
  git("diff");
  assert.equal(fs.existsSync(pwned), true, "without them, git runs it (the trap works)");
});

test("codex review (3rd): a safety option eaten as another option's value does not count", () => {
  // git reads -S, -G, -n, -L… with their value in the next word: there, --no-textconv is what
  // -S looks for, and textconv stays on.
  for (const line of ["git log -S --no-textconv -p --no-ext-diff", "git log -G --no-ext-diff --no-textconv -p",
    "git log -S --no-ext-diff --no-textconv", "git blame -L --no-textconv a.js", "git log -p --no-ext-diff -- --no-textconv",
    "git log -n --no-textconv -p --no-ext-diff"]) {
    assert.equal(ro(line), "command", line);
  }
  for (const line of ["git log -S foo --no-ext-diff --no-textconv", "git log -Sfoo -p --no-ext-diff --no-textconv",
    "git log -G 'a|b' --no-textconv --no-ext-diff", "git blame -L 1,9 --no-textconv a.js", "git log --grep=--no-textconv --oneline"]) {
    assert.equal(ro(line), "read-only", line);
  }
  // -S alone (pickaxe) compares the contents, with textconv: it needs both options too.
  assert.equal(ro("git log -S foo --oneline"), "command");
});

test("codex review (3rd): a format name from the configuration may hold %G (gpg)", () => {
  for (const line of ["git log --pretty=mine", "git log --format=mine -3", "git show --pretty=x --no-ext-diff --no-textconv",
    "git log --pretty=format:%G?", "git log --format=%GS"]) {
    assert.equal(ro(line), "command", line);
  }
  for (const line of ["git log --pretty=oneline", "git log --format=fuller -1", "git log --format=%h%x09%s", "git log --pretty=format:%h",
    "git log --format=tformat:x", "git log '--format=%h %an'"]) {
    assert.equal(ro(line), "read-only", line);
  }
});

test("env - (an empty environment) does not hide the command from the forbidden rules", () => {
  assert.equal(ro("env - git push"), "forbidden");
  assert.equal(ro("env -i -u X git push origin main"), "forbidden");
  // A wrapper that drops git's environment (env -u, env -i, exec -c) never lets git through on its own.
  for (const line of ["env -u GIT_CONFIG_COUNT git status", "env -i git log --oneline", "env - git status", "exec -c git status",
    "env --unset=GIT_PAGER git log --oneline", "GIT_CONFIG_COUNT=0 git status", "unset GIT_PAGER; git log --oneline"]) {
    assert.equal(ro(line), "command", line);
  }
});

test("codex review (3rd), kit: programs the firewall does not look into come to Claude, and are denied in read-only", () => {
  // The firewall (agentes-global) only follows the writes of the commands it knows: flock, a
  // shell with a script or python3 pass it without analysis. Here is the barrier that stops them.
  const call = (line) => ({ kind: "execute", title: line, rawInput: { CommandLine: line } });
  for (const line of ["flock /tmp/candado touch /tmp/fuera", "bash /tmp/ordenes.sh", "sh ./x.sh", "python3 x.py", "node x.js",
    "make", "chrt 1 touch /tmp/fuera", "unshare -r touch /tmp/fuera", "busybox sh x.sh", "./x.sh"]) {
    assert.equal(decide(call(line), { approve: "commands" }).action, "ask", line);
    assert.equal(decide(call(line), { approve: "read-only" }).action, "deny", line);
  }
});

test("codex review (4th): in a read-only job no git command reads the work tree, where attribute filters run", () => {
  const call = (line) => ({ kind: "execute", title: line, rawInput: { CommandLine: line } });
  // .git/info/attributes and core.attributesFile are not hidden by GIT_ATTR_SOURCE, and git
  // before 2.40 ignores it: the commands that run clean filters do not pass at all.
  for (const line of ["git status", "git status --short", "git diff --no-ext-diff --no-textconv", "git diff --cached --no-ext-diff --no-textconv",
    "git blame --no-textconv a.js", "git ls-files -m", "git ls-files --deleted", "git ls-files -dm", "git --no-pager status",
    "git log --oneline && git status", "git status | head"]) {
    const d = decide(call(line), { approve: "read-only" });
    assert.equal(d.action, "deny", line);
    assert.match(d.reason, /work tree/, line);
    assert.equal(decide(call(line), { approve: "commands" }).action, "allow", line);
  }
  for (const line of ["git log --oneline", "git log -p --no-ext-diff --no-textconv -3", "git show --no-ext-diff --no-textconv HEAD",
    "git ls-files", "git ls-files -o --exclude-standard", "git rev-parse HEAD", "git grep -n foo", "ls -la"]) {
    assert.equal(decide(call(line), { approve: "read-only" }).action, "allow", line);
  }
});

test("codex review (4th): a wrapper's long option counts by its unique prefix, as getopt_long reads it", () => {
  for (const line of ["env --split-s='git push origin main'", "env --split-str='git push'", "env --uns X git push",
    "xargs --arg lista git push", "xargs --replace git push", "sudo --us root git push", "timeout --sig KILL 5 git push",
    "time --out /dev/null git push", "nice --adj 5 git push"]) {
    assert.equal(ro(line), "forbidden", line);
  }
  assert.equal(ro("env --ignore-env git status"), "command");
  assert.equal(ro("env --c git log"), "command"); // --chdir: git is the folder, log the command
});

test("codex review (4th): .git/info (attributes, exclude) is git's own, like config and hooks", () => {
  const root = tmpDir();
  const edit = (p) => ({ kind: "edit", title: "Edit", rawInput: { Path: p } });
  const d = decide(edit(path.join(root, ".git", "info", "attributes")), { approve: "commands", roots: [root], cwd: root });
  assert.equal(d.action, "deny");
  assert.match(d.reason, /\.git\/info/);
  for (const line of ["echo '* filter=x' > .git/info/attributes", "cp a .git/info/attributes", "tee -a .git/info/exclude < x"]) {
    assert.equal(ro(line, root), "forbidden", line);
  }
  assert.equal(ro("cat .git/info/exclude", root), "read-only");
});
