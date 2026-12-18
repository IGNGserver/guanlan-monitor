import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  RELEASE_MANIFEST_PATHS,
  classifyReleaseMetadata,
  resolveReleaseScope,
} from "./release-meta-scope.mjs";

const scopeScript = fileURLToPath(new URL("./release-meta-scope.mjs", import.meta.url));

function git(root, args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
}

function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function createRepo(t, version = "1.2.3") {
  const root = mkdtempSync(path.join(os.tmpdir(), "release-meta-scope-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ["init", "-q"]);
  git(root, ["config", "user.name", "Test"]);
  git(root, ["config", "user.email", "test@example.invalid"]);
  writeFileSync(path.join(root, "VERSION"), `${version}\n`);
  for (const manifest of RELEASE_MANIFEST_PATHS) {
    writeJson(path.join(root, manifest), { name: manifest, version, private: true });
  }
  mkdirSync(path.join(root, ".github", "release-notes"), { recursive: true });
  writeFileSync(path.join(root, `.github/release-notes/v${version}.md`), "# Notes\n");
  mkdirSync(path.join(root, "scripts"), { recursive: true });
  writeFileSync(path.join(root, "scripts/tool.mjs"), "console.log('base');\n");
  writeFileSync(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "base"]);
  return { root, base: git(root, ["rev-parse", "HEAD"]).trim() };
}

function commit(root, mutate) {
  mutate();
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "change"]);
  return git(root, ["rev-parse", "HEAD"]).trim();
}

function setVersion(root, version) {
  writeFileSync(path.join(root, "VERSION"), `${version}\n`);
  for (const manifest of RELEASE_MANIFEST_PATHS) {
    const file = path.join(root, manifest);
    const value = JSON.parse(readFileSync(file, "utf8"));
    value.version = version;
    writeJson(file, value);
  }
}

test("pure release metadata uses the fast path deterministically", (t) => {
  const { root, base } = createRepo(t);
  const head = commit(root, () => {
    setVersion(root, "1.2.4");
    writeFileSync(path.join(root, ".github/release-notes/v1.2.4.md"), "# 1.2.4\n");
  });
  const first = classifyReleaseMetadata({ root, base, head });
  const second = classifyReleaseMetadata({ root, base, head });
  assert.deepEqual(first, second);
  assert.equal(first.mode, "meta");
  assert.equal(first.reason, "release_metadata_only");
  assert.equal(first.files.length, 8);
  assert.ok(first.files.includes("VERSION"));
  assert.ok(first.files.includes(".github/release-notes/v1.2.4.md"));
});

test("top-level version-only manifest edits plus notes still use the fast path", (t) => {
  const { root, base } = createRepo(t);
  const head = commit(root, () => {
    const file = path.join(root, "apps/server/package.json");
    const value = JSON.parse(readFileSync(file, "utf8"));
    value.version = "1.2.4";
    writeJson(file, value);
    writeFileSync(path.join(root, ".github/release-notes/v1.2.4.md"), "# 1.2.4\n");
  });
  const result = classifyReleaseMetadata({ root, base, head });
  assert.equal(result.mode, "meta");
  assert.equal(result.files.length, 2);
});

test("dependency and script changes return to full verification", (t) => {
  const dependencyRepo = createRepo(t);
  const dependencyHead = commit(dependencyRepo.root, () => {
    const file = path.join(dependencyRepo.root, "apps/server/package.json");
    const value = JSON.parse(readFileSync(file, "utf8"));
    value.dependencies = { "left-pad": "1.3.0" };
    writeJson(file, value);
  });
  const dependency = classifyReleaseMetadata({
    root: dependencyRepo.root, base: dependencyRepo.base, head: dependencyHead,
  });
  assert.equal(dependency.mode, "full");
  assert.equal(dependency.reason, "non_version_field:apps/server/package.json");

  const scriptRepo = createRepo(t);
  const scriptHead = commit(scriptRepo.root, () => {
    writeFileSync(path.join(scriptRepo.root, "scripts/tool.mjs"), "console.log('changed');\n");
  });
  const script = classifyReleaseMetadata({
    root: scriptRepo.root, base: scriptRepo.base, head: scriptHead,
  });
  assert.equal(script.mode, "full");
  assert.match(script.reason, /^unsupported:/);
});

test("unknown paths, workflow edits, nested manifests and deletions fail closed", (t) => {
  const workflowRepo = createRepo(t);
  const workflowHead = commit(workflowRepo.root, () => {
    mkdirSync(path.join(workflowRepo.root, ".github/workflows"), { recursive: true });
    writeFileSync(path.join(workflowRepo.root, ".github/workflows/ci.yml"), "name: test\n");
  });
  assert.equal(classifyReleaseMetadata({
    root: workflowRepo.root, base: workflowRepo.base, head: workflowHead,
  }).reason, "unsupported:.github/workflows/ci.yml");

  const unknownRepo = createRepo(t);
  const unknownHead = commit(unknownRepo.root, () => {
    writeFileSync(path.join(unknownRepo.root, "README.md"), "# changed\n");
  });
  assert.equal(classifyReleaseMetadata({
    root: unknownRepo.root, base: unknownRepo.base, head: unknownHead,
  }).reason, "unsupported:README.md");

  const nestedRepo = createRepo(t);
  const nestedHead = commit(nestedRepo.root, () => {
    writeJson(path.join(nestedRepo.root, "website/package.json"), { version: "1.2.4" });
  });
  assert.equal(classifyReleaseMetadata({
    root: nestedRepo.root, base: nestedRepo.base, head: nestedHead,
  }).reason, "unsupported:website/package.json");

  const deletedRepo = createRepo(t);
  const deletedHead = commit(deletedRepo.root, () => {
    rmSync(path.join(deletedRepo.root, ".github/release-notes/v1.2.3.md"));
  });
  const deleted = classifyReleaseMetadata({
    root: deletedRepo.root, base: deletedRepo.base, head: deletedHead,
  });
  assert.equal(deleted.mode, "full");
  assert.match(deleted.reason, /^deleted:/);
});

test("invalid revision, missing commit, same tree and bad JSON fail closed", (t) => {
  const { root, base } = createRepo(t);
  assert.equal(classifyReleaseMetadata({ root, base: "0".repeat(40), head: base }).reason, "invalid_revision");
  assert.equal(classifyReleaseMetadata({ root, base, head: "f".repeat(40) }).reason, "missing_commit");
  assert.equal(classifyReleaseMetadata({ root, base, head: base }).reason, "no_changes");

  const badHead = commit(root, () => {
    writeFileSync(path.join(root, "package.json"), "{ broken");
  });
  const result = classifyReleaseMetadata({ root, base, head: badHead });
  assert.equal(result.mode, "full");
  assert.equal(result.reason, "invalid_json:package.json");
});

test("metadata diff with a missing version note stays metadata so the fast gate can fail", (t) => {
  const { root, base } = createRepo(t);
  const head = commit(root, () => setVersion(root, "1.2.4"));
  const result = classifyReleaseMetadata({ root, base, head });
  assert.equal(result.mode, "meta");
  assert.equal(result.files.length, 7);
});

test("CLI entrypoint writes the same mode to GITHUB_OUTPUT on repeated runs", (t) => {
  const { root, base } = createRepo(t);
  const head = commit(root, () => {
    setVersion(root, "1.2.4");
    writeFileSync(path.join(root, ".github/release-notes/v1.2.4.md"), "# 1.2.4\n");
  });
  const outputFile = path.join(root, "github-output.txt");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const run = spawnSync(process.execPath, [scopeScript, "--root", root, "--base", base, "--head", head], {
      cwd: root,
      env: { ...process.env, GITHUB_OUTPUT: outputFile },
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /"mode": "meta"/);
  }
  assert.equal(
    readFileSync(outputFile, "utf8"),
    "mode=meta\nreason=release_metadata_only\nmode=meta\nreason=release_metadata_only\n",
  );
});

test("event resolution: PR and push use their base/head, other events stay full", (t) => {
  const { root, base } = createRepo(t);
  const head = commit(root, () => setVersion(root, "1.2.4"));
  assert.equal(resolveReleaseScope({
    GITHUB_EVENT_NAME: "pull_request", PR_BASE_SHA: base, PR_HEAD_SHA: head,
  }, root).mode, "meta");
  assert.equal(resolveReleaseScope({
    GITHUB_EVENT_NAME: "push", PUSH_BEFORE_SHA: base, PUSH_HEAD_SHA: head,
  }, root).mode, "meta");
  assert.equal(resolveReleaseScope({ GITHUB_EVENT_NAME: "workflow_dispatch" }, root).mode, "full");
});
