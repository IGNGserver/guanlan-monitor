#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

export const RELEASE_MANIFEST_PATHS = Object.freeze([
  "package.json",
  "apps/server/package.json",
  "apps/web/package.json",
  "apps/desktop/package.json",
  "packages/shared/package.json",
  "packages/console-ui/package.json",
]);

const NOTES_PATH = /^\.github\/release-notes\/v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)\.md$/;
const SHA = /^[0-9a-f]{40}$/;

function git(root, args, encoding = "utf8") {
  return execFileSync("git", ["-C", root, ...args], {
    encoding,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function commitExists(root, sha) {
  try {
    git(root, ["cat-file", "-e", `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

function readBlob(root, revision, file) {
  try {
    return git(root, ["show", `${revision}:${file}`]);
  } catch {
    return null;
  }
}

function parseNameStatus(output) {
  const tokens = output.split("\0");
  const entries = [];
  for (let index = 0; index < tokens.length;) {
    const status = tokens[index++];
    if (!status) continue;
    const file = tokens[index++];
    if (file === undefined) return null;
    entries.push({ status: status[0], path: file });
  }
  return entries;
}

function parsePackage(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function full(reason, base, head, files = []) {
  return { mode: "full", reason, base: base ?? null, head: head ?? null, files };
}

/**
 * Classify a base..head diff. Only release version metadata may take the fast
 * path; any dependency, script, workflow, unknown path or non-version package
 * field returns to the full verification suite.
 */
export function classifyReleaseMetadata({ root, base, head }) {
  if (!SHA.test(base ?? "") || !SHA.test(head ?? "") || /^0+$/.test(base)) {
    return full("invalid_revision", base, head);
  }
  if (!commitExists(root, base) || !commitExists(root, head)) {
    return full("missing_commit", base, head);
  }
  if (base === head) return full("no_changes", base, head);

  let entries;
  try {
    entries = parseNameStatus(git(root, [
      "diff", "--name-status", "--no-renames", "-z", base, head,
    ]));
  } catch {
    return full("diff_failed", base, head);
  }
  if (!entries) return full("invalid_diff", base, head);
  if (entries.length === 0) return full("no_changes", base, head);

  const files = [];
  for (const entry of entries) {
    if (entry.status === "D") return full(`deleted:${entry.path}`, base, head);
    if (entry.path === "VERSION") {
      if (entry.status !== "M") return full(`unexpected_status:${entry.path}`, base, head);
      const value = readBlob(root, head, entry.path);
      if (value === null) return full(`missing_file:${entry.path}`, base, head);
      files.push(entry.path);
      continue;
    }
    if (RELEASE_MANIFEST_PATHS.includes(entry.path)) {
      if (entry.status !== "M") return full(`unexpected_status:${entry.path}`, base, head);
      const beforeText = readBlob(root, base, entry.path);
      const afterText = readBlob(root, head, entry.path);
      if (beforeText === null || afterText === null) {
        return full(`missing_file:${entry.path}`, base, head);
      }
      const before = parsePackage(beforeText);
      const after = parsePackage(afterText);
      if (!before || !after) return full(`invalid_json:${entry.path}`, base, head);
      const { version: _beforeVersion, ...beforeRest } = before;
      const { version: _afterVersion, ...afterRest } = after;
      if (!isDeepStrictEqual(beforeRest, afterRest)) {
        return full(`non_version_field:${entry.path}`, base, head);
      }
      files.push(entry.path);
      continue;
    }
    if (NOTES_PATH.test(entry.path)) {
      if (entry.status !== "A" && entry.status !== "M") {
        return full(`unexpected_status:${entry.path}`, base, head);
      }
      files.push(entry.path);
      continue;
    }
    return full(`unsupported:${entry.path}`, base, head);
  }

  return {
    mode: "meta",
    reason: "release_metadata_only",
    base,
    head,
    files: files.sort(),
  };
}

export function resolveReleaseScope(environment, root) {
  const event = environment.GITHUB_EVENT_NAME;
  if (event === "pull_request") {
    return classifyReleaseMetadata({
      root,
      base: environment.PR_BASE_SHA,
      head: environment.PR_HEAD_SHA,
    });
  }
  if (event === "push") {
    return classifyReleaseMetadata({
      root,
      base: environment.PUSH_BEFORE_SHA,
      head: environment.PUSH_HEAD_SHA,
    });
  }
  return full("unsupported_event", environment.PR_BASE_SHA, environment.PR_HEAD_SHA);
}

function parseArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!["--root", "--base", "--head"].includes(key) || !argv[index + 1]) {
      throw new Error(`Unsupported argument: ${key}`);
    }
    values[key.slice(2)] = argv[++index];
  }
  return values;
}

function writeOutputs(result) {
  if (!process.env.GITHUB_OUTPUT) return;
  const reason = String(result.reason).replace(/[\r\n]+/g, " ");
  appendFileSync(process.env.GITHUB_OUTPUT, `mode=${result.mode}\nreason=${reason}\n`);
}

function main() {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  let result;
  try {
    const args = parseArgs(process.argv.slice(2));
    const root = path.resolve(args.root ?? process.env.GITHUB_WORKSPACE ?? projectRoot);
    if (args.base || args.head) {
      result = classifyReleaseMetadata({ root, base: args.base, head: args.head });
    } else {
      result = resolveReleaseScope(process.env, root);
    }
  } catch (error) {
    const detail = String(error instanceof Error ? error.message : error).replace(/[\r\n]+/g, " ");
    result = full(`classification_error:${detail}`, null, null);
  }
  console.log(JSON.stringify(result, null, 2));
  writeOutputs(result);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
