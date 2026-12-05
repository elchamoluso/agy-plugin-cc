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
    "ls -la", "git status", "git diff HEAD~1 -- src", "git log --oneline -5", "rg -n foo src | head -20",
    "cat README.md 2>/dev/null", "find . -name '*.mjs'", "sed -n 1,20p a.js", "git branch -a", "node --version",
    "wc -l *.md && pwd", "git -C /tmp/x status", "jq .name package.json", "git remote -v", "git config --get user.name"
  ]) {
    assert.equal(kind(line), "read-only", line);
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
  assert.equal(kind("grep -r login src"), "read-only");
  assert.equal(kind("echo deploy"), "read-only");
  assert.equal(kind("cat secrets.md"), "read-only");
});

test("decide: modes for commands", () => {
  const call = (line) => ({ kind: "execute", title: line, rawInput: { CommandLine: line } });
  assert.equal(decide(call("git status"), { approve: "commands" }).action, "allow");
  assert.equal(decide(call("git status"), { approve: "all" }).action, "ask");
  assert.equal(decide(call("git status"), { approve: "read-only" }).action, "allow");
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
    "git remote show -n origin", "uniq in", "xxd -c 16 f", "tree -L 2", "git config get user.name", "date +%F"]) {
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
  for (const line of ["/usr/bin/ls -la", "LC_ALL=C ls", "GIT_PAGER=cat git log", "node --version", "timeout 5 git status",
    "env -i ls", "bash -lc 'git status'", "command -v rm", "if test -f x; then cat x; fi", "{ ls; }", "echo $HOME"]) {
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
    "cat ~/s?crets/t", "cat ~/{secrets,x}/token", "cat ~/[s]ecrets/t", "grep -r password ~", "rg pass /home", "cd ~ && rg pass",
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
  assert.equal(ro("LC_ALL=C; ls"), "read-only");
});
