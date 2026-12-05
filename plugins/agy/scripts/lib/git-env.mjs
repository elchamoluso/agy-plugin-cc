// The environment agy runs in: git with the programs of its configuration switched off.
//
// The policy lets agy run some git commands on its own (git status, git log…), and git may run
// programs named in its configuration while it does: a core.fsmonitor hook, a pager, gpg to
// check signatures (log.showSignature, or a format with %G), the post-index-change hook when it
// refreshes the index, a clean filter that a .gitattributes in the work tree switches on. The
// broker starts agy with this environment, which every command agy runs inherits: what the
// command line cannot switch off, the environment does. The policy, for its part, never lets a
// wrapper (env -u, env -i, exec -c) or an assignment run a git command on its own, so a command
// that drops these variables comes to Claude.

import { spawnSync } from "node:child_process";

// git's empty tree, per object format: GIT_ATTR_SOURCE pointing at it hides the work tree's
// .gitattributes (git 2.40 and later; older ones ignore the variable).
export const EMPTY_TREE = {
  sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321"
};

// Settings that win over every configuration file (they count as `git -c`).
const ALWAYS = [
  ["core.fsmonitor", "false"],
  ["core.pager", "cat"],
  ["log.showSignature", "false"],
  ["format.pretty", "medium"]
];
// Only in read-only jobs: no hooks at all, and no filters or drivers from the work tree's
// .gitattributes. In the other modes agy may commit, and a commit needs the project's hooks
// and filters (git-lfs, line endings).
const READ_ONLY = [["core.hooksPath", "/dev/null"]];

// The object format of the repository `cwd` is in: "sha1" (also outside a repository), "sha256".
export function objectFormat(cwd, { git = "git" } = {}) {
  const r = spawnSync(git, ["rev-parse", "--show-object-format"], {
    cwd,
    encoding: "utf8",
    timeout: 5000,
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }
  });
  const format = r.status === 0 ? r.stdout.trim() : "";
  return Object.hasOwn(EMPTY_TREE, format) ? format : "sha1";
}

// `base` (process.env) with git's programs switched off. Settings already in GIT_CONFIG_COUNT
// stay, before ours, so ours win; GIT_CONFIG_PARAMETERS (what `git -c` hands to the git it
// runs) is read after them and would win, so it goes.
export function gitEnvironment(base, { approve = "commands", format = "sha1" } = {}) {
  const env = { ...base };
  delete env.GIT_CONFIG_PARAMETERS;
  const settings = approve === "read-only" ? [...ALWAYS, ...READ_ONLY] : ALWAYS;
  let count = /^\d+$/.test(env.GIT_CONFIG_COUNT ?? "") ? Number(env.GIT_CONFIG_COUNT) : 0;
  if (count > 1000) {
    count = 0;
  }
  for (const [key, value] of settings) {
    env[`GIT_CONFIG_KEY_${count}`] = key;
    env[`GIT_CONFIG_VALUE_${count}`] = value;
    count += 1;
  }
  env.GIT_CONFIG_COUNT = String(count);
  env.GIT_PAGER = "cat";
  env.PAGER = "cat";
  env.GIT_OPTIONAL_LOCKS = "0";
  if (approve === "read-only") {
    env.GIT_ATTR_SOURCE = EMPTY_TREE[format] ?? EMPTY_TREE.sha1;
  }
  return env;
}
