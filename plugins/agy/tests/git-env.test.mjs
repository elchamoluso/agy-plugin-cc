// The environment the broker gives agy: with real git, the programs of git's configuration that
// a command the policy lets through on its own could run (a fsmonitor hook, a pager, gpg, the
// post-index-change hook, a clean filter) leave a mark when they run. Each check runs the same
// command first without the environment, so a check that sees no mark is not a check that
// could never see one.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { EMPTY_TREE, gitEnvironment, objectFormat } from "../scripts/lib/git-env.mjs";
import { classifyCommand } from "../scripts/lib/policy.mjs";
import { tmpDir } from "./helpers.mjs";

const hasGit = spawnSync("git", ["--version"]).status === 0;
const gitVersion = hasGit ? spawnSync("git", ["--version"], { encoding: "utf8" }).stdout.match(/(\d+)\.(\d+)/).slice(1).map(Number) : [0, 0];
const attrSource = gitVersion[0] > 2 || (gitVersion[0] === 2 && gitVersion[1] >= 40);
const hasScript = process.platform === "linux" && spawnSync("script", ["--version"]).status === 0;

// A clean environment for the "without" runs: none of ours, and none the test runner had.
const plain = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|PAGER$)/.test(k)));

test("gitEnvironment: our settings come last and win; git -c's hand-over goes", () => {
  const env = gitEnvironment({ HOME: "/h", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "x", GIT_CONFIG_PARAMETERS: "'core.fsmonitor'='/evil'" });
  assert.equal(env.HOME, "/h");
  assert.equal(env.GIT_CONFIG_PARAMETERS, undefined);
  assert.equal(env.GIT_CONFIG_KEY_0, "user.name");
  const settings = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]);
  assert.deepEqual(settings, [["user.name", "x"], ["core.fsmonitor", "false"], ["core.pager", "cat"], ["log.showSignature", "false"], ["format.pretty", "medium"]]);
  assert.deepEqual([env.GIT_PAGER, env.PAGER, env.GIT_OPTIONAL_LOCKS, env.GIT_ATTR_SOURCE], ["cat", "cat", "0", undefined]);

  const ro = gitEnvironment({ GIT_CONFIG_COUNT: "bogus" }, { approve: "read-only", format: "sha256" });
  assert.equal(ro.GIT_CONFIG_KEY_0, "core.fsmonitor");
  assert.equal(ro[`GIT_CONFIG_KEY_${Number(ro.GIT_CONFIG_COUNT) - 1}`], "core.hooksPath");
  assert.equal(ro.GIT_ATTR_SOURCE, EMPTY_TREE.sha256);
  assert.equal(gitEnvironment({}, { approve: "read-only" }).GIT_ATTR_SOURCE, EMPTY_TREE.sha1);
});

function repo({ format = "sha1" } = {}) {
  const dir = tmpDir("agy-gitenv-");
  const r = path.join(dir, "r");
  const mark = path.join(dir, "MARKS");
  const git = (...args) => {
    const out = spawnSync("git", args, { cwd: r, env: plain, encoding: "utf8" });
    assert.equal(out.status, 0, `git ${args.join(" ")}: ${out.stderr}`);
    return out.stdout.trim();
  };
  fs.mkdirSync(r);
  git("init", "-q", `--object-format=${format}`);
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(r, "a.txt"), "a\n");
  git("add", "a.txt");
  git("commit", "-qm", "one");
  const marker = path.join(dir, "marker.sh");
  fs.writeFileSync(marker, `#!/bin/sh\necho "$0 $*" >> '${mark}'\nexit 0\n`, { mode: 0o755 });
  const filter = path.join(dir, "filter.sh");
  fs.writeFileSync(filter, `#!/bin/sh\necho "filter $*" >> '${mark}'\ncat\n`, { mode: 0o755 });
  // Runs `line` (a command the policy lets through) in the repository; returns the marks it left.
  const run = (line, env, { tty = false } = {}) => {
    fs.rmSync(mark, { force: true });
    const touched = new Date(Date.now() + 2000);
    fs.utimesSync(path.join(r, "a.txt"), touched, touched); // stat info out of date: git must look again
    const argv = tty ? ["script", ["-qec", line, "/dev/null"]] : ["sh", ["-c", line]];
    spawnSync(argv[0], argv[1], { cwd: r, env, stdio: ["ignore", "ignore", "ignore"], timeout: 10000 });
    return fs.existsSync(mark) ? fs.readFileSync(mark, "utf8").split("\n").filter(Boolean).length : 0;
  };
  return { dir, r, git, run, marker, filter };
}

const readOnly = (line) => assert.equal(classifyCommand(line, { cwd: "/tmp" }).kind, "read-only", line);

for (const approve of ["commands", "read-only"]) {
  test(`${approve}: a fsmonitor hook, gpg (log.showSignature, format.pretty) and the pager do not run`, { skip: !hasGit }, () => {
    const { r, git, run, marker } = repo();
    const env = gitEnvironment(plain, { approve });

    git("config", "core.fsmonitor", marker);
    readOnly("git status --short");
    assert.ok(run("git status --short", plain) > 0, "the fsmonitor hook runs without the environment");
    assert.equal(run("git status --short", env), 0);
    git("config", "--unset", "core.fsmonitor");

    // A commit with a signature: showing it asks gpg (here, the marker) to check it.
    const tree = git("rev-parse", "HEAD^{tree}");
    const parent = git("rev-parse", "HEAD");
    const body = `tree ${tree}\nparent ${parent}\nauthor t <t@t> 1700000000 +0000\ncommitter t <t@t> 1700000000 +0000\n` +
      "gpgsig -----BEGIN PGP SIGNATURE-----\n \n iQEzBAABCAAdFiEE\n -----END PGP SIGNATURE-----\n\nsigned\n";
    const signed = spawnSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: r, input: body, encoding: "utf8", env: plain }).stdout.trim();
    git("update-ref", "refs/heads/signed", signed);
    git("config", "gpg.program", marker);
    git("config", "log.showSignature", "true");
    readOnly("git log -1 signed");
    assert.ok(run("git log -1 signed", plain) > 0, "gpg runs without the environment");
    assert.equal(run("git log -1 signed", env), 0);
    git("config", "--unset", "log.showSignature");
    git("config", "format.pretty", "%h %G?");
    assert.ok(run("git log -1 signed", plain) > 0);
    assert.equal(run("git log -1 signed", env), 0);
    git("config", "--unset", "format.pretty");

    if (hasScript) {
      git("config", "core.pager", marker);
      git("config", "pager.log", marker);
      readOnly("git log --oneline");
      assert.ok(run("git log --oneline", plain, { tty: true }) > 0, "the pager runs under a terminal without the environment");
      assert.equal(run("git log --oneline", env, { tty: true }), 0);
    }
  });

  test(`${approve}: git status leaves .git/index as it was`, { skip: !hasGit }, () => {
    const { r, run } = repo();
    const index = path.join(r, ".git", "index");
    const before = fs.readFileSync(index);
    run("git status", plain);
    assert.notDeepEqual(fs.readFileSync(index), before, "without the environment git status refreshes the index");
    const now = fs.readFileSync(index);
    run("git status", gitEnvironment(plain, { approve }));
    assert.deepEqual(fs.readFileSync(index), now);
  });
}

test("read-only: no hooks (git diff refreshes the index even without optional locks) and no clean filter from the work tree", { skip: !hasGit }, () => {
  const { r, git, run, marker, filter } = repo();
  const env = gitEnvironment(plain, { approve: "read-only" });
  fs.copyFileSync(marker, path.join(r, ".git", "hooks", "post-index-change"));
  fs.chmodSync(path.join(r, ".git", "hooks", "post-index-change"), 0o755);
  readOnly("git diff --no-ext-diff --no-textconv");
  assert.ok(run("git diff --no-ext-diff --no-textconv", { ...plain, GIT_OPTIONAL_LOCKS: "0" }) > 0, "the hook runs without the rest of the environment");
  assert.equal(run("git diff --no-ext-diff --no-textconv", env), 0);
  fs.rmSync(path.join(r, ".git", "hooks", "post-index-change"));

  if (attrSource) {
    fs.writeFileSync(path.join(r, ".gitattributes"), "*.txt filter=x\n");
    git("add", ".gitattributes");
    git("commit", "-qm", "attributes");
    git("config", "filter.x.clean", filter);
    for (const line of ["git status --short", "git diff --no-ext-diff --no-textconv", "git blame --no-textconv a.txt", "git ls-files -m"]) {
      readOnly(line);
      assert.ok(run(line, plain) > 0, `${line}: the filter runs without the environment`);
      assert.equal(run(line, env), 0, line);
    }
  }
});

test("objectFormat: the empty tree of a sha256 repository is its own", { skip: !hasGit || !attrSource }, () => {
  const { r } = repo({ format: "sha256" });
  assert.equal(objectFormat(r), "sha256");
  assert.equal(objectFormat(tmpDir("agy-norepo-")), "sha1");
  const out = spawnSync("git", ["status", "--short"], { cwd: r, env: gitEnvironment(plain, { approve: "read-only", format: objectFormat(r) }), encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
});
