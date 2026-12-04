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
