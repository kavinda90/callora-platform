#!/usr/bin/env node
// Callora factory board — a local, read-only view of the software factory.
//
//   npm run board            → http://localhost:4321
//   PORT=5000 npm run board
//
// No dependencies. Reads the same files the agents write (docs/backlog.md, docs/plans/,
// docs/reviews/, docs/proposals/, docs/decisions.md) plus git branches, and optionally
// GitHub PRs via the `gh` CLI if it's installed and logged in.
//
// Sources:
//   "github"   (default) — origin/main for the backlog, and each cal-### branch for
//                          in-progress plans/reviews. Click "Fetch" to pull new state.
//   "worktree"           — your local files, as they are on disk right now.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const PORT = Number(process.env.PORT || 4321);
const HOST = "127.0.0.1"; // never expose beyond this machine

const STAGES = ["spec", "plan", "build", "test", "review", "merged"];
const ID_RE = /CAL-(\d{3,})/i;

// ---------------------------------------------------------------- git helpers

function git(args, { timeout = 5000 } = {}) {
  try {
    return execFileSync("git", args, {
      cwd: ROOT,
      encoding: "utf8",
      timeout,
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function refExists(ref) {
  return git(["rev-parse", "--verify", "--quiet", ref]) !== null;
}

/** Read a repo-relative file from a git ref, or from disk when ref is null. */
function readAt(ref, rel) {
  if (!ref) {
    try {
      return fs.readFileSync(path.join(ROOT, rel), "utf8");
    } catch {
      return null;
    }
  }
  return git(["show", `${ref}:${rel}`]);
}

/** List file names directly under a repo-relative dir at a ref (or on disk). */
function listAt(ref, dir) {
  if (!ref) {
    try {
      return fs.readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith(".md"));
    } catch {
      return [];
    }
  }
  const out = git(["ls-tree", "--name-only", `${ref}:${dir}`]);
  return out ? out.split("\n").filter((f) => f.endsWith(".md")) : [];
}

function baseRef(source) {
  if (source === "worktree") return null;
  if (refExists("origin/main")) return "origin/main";
  return "HEAD";
}

/** Branches whose name contains cal-###, local and remote, deduped by name. */
function itemBranches() {
  const out =
    git([
      "for-each-ref",
      "--format=%(refname)|%(refname:short)|%(committerdate:iso8601)|%(subject)",
      "refs/heads",
      "refs/remotes/origin",
    ]) || "";
  const mergedOut = (git(["branch", "-a", "--merged", baseRef("github") || "HEAD", "--format=%(refname)"]) || "")
    .split("\n")
    .filter(Boolean);
  const merged = new Set(mergedOut);
  const byId = new Map();
  for (const line of out.split("\n").filter(Boolean)) {
    const [full, short, date, subject] = line.split("|");
    const m = short.match(ID_RE);
    if (!m || short.endsWith("/HEAD")) continue;
    const id = `CAL-${m[1]}`;
    const name = short.replace(/^origin\//, "");
    const isRemote = full.startsWith("refs/remotes/");
    const prev = byId.get(id);
    // Prefer the remote copy (that's what agents push); keep the newest.
    if (!prev || (isRemote && !prev.isRemote) || date > prev.date) {
      byId.set(id, { id, name, ref: short, date, subject, isRemote, merged: merged.has(full) });
    }
  }
  return byId;
}

// ------------------------------------------------------------- optional gh PRs

let prCache = { at: 0, data: [] };
function pullRequests() {
  if (Date.now() - prCache.at < 60_000) return prCache.data;
  let data = [];
  try {
    const out = execFileSync(
      "gh",
      ["pr", "list", "--state", "all", "--limit", "100", "--json", "number,title,state,headRefName,url,isDraft"],
      { cwd: ROOT, encoding: "utf8", timeout: 8000, stdio: ["ignore", "pipe", "ignore"] }
    );
    data = JSON.parse(out);
  } catch {
    data = []; // gh not installed / not logged in — board still works without it
  }
  prCache = { at: Date.now(), data };
  return data;
}

// ---------------------------------------------------------------- parsers

function splitRow(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

function stripMd(s) {
  return (s || "").replace(/`/g, "").replace(/\*\*/g, "").trim();
}

/** docs/backlog.md → [{ id, title, type, owner, score, notes, needsApproval, section }] */
function parseBacklog(md) {
  const items = [];
  const sections = [];
  let section = null;
  let headers = null;
  for (const line of (md || "").split("\n")) {
    const h = line.match(/^##\s+(.+?)\s*$/);
    if (h) {
      section = h[1].trim();
      sections.push(section);
      headers = null;
      continue;
    }
    if (!section || !line.trim().startsWith("|")) continue;
    const cells = splitRow(line);
    if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue; // separator row
    if (!headers) {
      headers = cells.map((c) => c.toLowerCase());
      continue;
    }
    const row = Object.fromEntries(headers.map((k, i) => [k, cells[i] ?? ""]));
    const id = (row.id || "").match(ID_RE);
    if (!id) continue;
    items.push({
      id: `CAL-${id[1]}`,
      title: stripMd(row.title),
      type: stripMd(row.type),
      owner: stripMd(row.owner),
      score: stripMd(row.score),
      notes: stripMd(row.notes),
      needsApproval: /^yes/i.test(row["needs approval"] || ""),
      section,
    });
  }
  return { items, sections };
}

function frontmatter(md) {
  const m = (md || "").match(/^---\n([\s\S]*?)\n---/);
  if (!m) return {};
  const out = {};
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^([\w-]+):\s*(.*?)\s*(#.*)?$/);
    if (kv) out[kv[1]] = kv[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

/** "- 2026-11-28 qa: added 12 tests (abc123)" lines under a plan's "## Log". */
function planLog(md) {
  const log = [];
  const text = md || "";
  const start = text.search(/^##\s+Log\s*$/im);
  if (start === -1) return log;
  const rest = text.slice(start).replace(/^##\s+Log\s*$/im, "");
  const next = rest.search(/^##\s/m);
  const body = next === -1 ? rest : rest.slice(0, next);
  for (const line of body.split("\n")) {
    const e = line.match(/^\s*-\s*(\d{4}-\d{2}-\d{2})\s+([\w-]+):\s*(.+)$/);
    if (e) log.push({ date: e[1], role: e[2].toLowerCase(), text: e[3] });
  }
  return log;
}

function reviewVerdict(md) {
  const m = (md || "").match(/verdict[^A-Za-z]*\**\s*(PASS WITH NOTES|PASS|BLOCK)/i);
  return m ? m[1].toUpperCase() : md ? "PENDING" : null;
}

function parseDecisions(md) {
  const out = [];
  const re = /^##\s+(D-\d+)\s+—\s+(\S+)\s+—\s+(.+)$/gm;
  let m;
  while ((m = re.exec(md || ""))) out.push({ id: m[1], date: m[2], title: m[3].trim() });
  return out;
}

// ---------------------------------------------------------------- board model

function findFile(refs, dir, id) {
  for (const ref of refs) {
    const name = listAt(ref, dir).find((f) => f.toUpperCase().startsWith(id + "-") || f.toUpperCase() === id + ".MD");
    if (name) {
      const rel = `${dir}/${name}`;
      return { ref, rel, text: readAt(ref, rel) };
    }
  }
  return null;
}

function buildBoard(source) {
  const base = baseRef(source);
  const backlogMd = readAt(base, "docs/backlog.md");
  const { items, sections } = parseBacklog(backlogMd);
  const branches = itemBranches();
  const prs = pullRequests();

  const enriched = items.map((it) => {
    const br = branches.get(it.id) || null;
    // Look in main first, then (if not merged yet) on the item's own branch.
    const refs = [base];
    if (br && source !== "worktree") refs.push(br.ref);
    if (br && source === "worktree") refs.push(br.ref);
    const plan = findFile(refs, "docs/plans", it.id);
    const review =
      findFile(refs, "docs/reviews", `${it.id}-security`) ||
      findFile(refs, "docs/reviews", it.id);
    const log = planLog(plan?.text);
    const pr =
      prs.find((p) => p.headRefName && p.headRefName.toUpperCase().includes(it.id)) ||
      prs.find((p) => (p.title || "").toUpperCase().includes(it.id)) ||
      null;
    const verdict = reviewVerdict(review?.text);
    const roles = new Set(log.map((l) => l.role));

    const isDone = /^done/i.test(it.section);
    const merged = isDone || !!(br && br.merged) || pr?.state === "MERGED";
    const done = {
      spec: !!plan || merged,
      plan: /^##\s+Technical plan/im.test(plan?.text || "") || merged,
      build: !!br || ["backend-dev", "frontend-dev", "db-migration", "devops"].some((r) => roles.has(r)) || merged,
      test: roles.has("qa") || merged,
      review: !!review || merged,
      merged,
    };
    let stage = "backlog";
    for (const s of STAGES) if (done[s]) stage = s;

    return {
      ...it,
      done,
      stage,
      branch: br ? { name: br.name, date: br.date, subject: br.subject, merged: br.merged } : null,
      planPath: plan?.rel || null,
      planRef: plan?.ref || null,
      reviewPath: review?.rel || null,
      verdict,
      log,
      pr: pr ? { number: pr.number, state: pr.isDraft ? "DRAFT" : pr.state, url: pr.url } : null,
    };
  });

  const proposals = listAt(base, "docs/proposals")
    .filter((f) => f.toLowerCase() !== "readme.md")
    .map((f) => {
      const fm = frontmatter(readAt(base, `docs/proposals/${f}`));
      return { file: f, title: fm.title || f, type: fm.type || "", status: fm.status || "new", date: fm.date || "", priority: fm["priority-hint"] || "" };
    });

  const head = git(["log", "-1", "--format=%h %cr — %s", base || "HEAD"])?.trim() || "";
  return {
    source,
    base: base || "working tree",
    head,
    generatedAt: new Date().toISOString(),
    sections,
    stages: STAGES,
    items: enriched,
    proposals,
    decisions: parseDecisions(readAt(base, "docs/decisions.md")),
    ghAvailable: prs.length > 0,
  };
}

function itemDetail(source, id) {
  const board = buildBoard(source);
  const it = board.items.find((i) => i.id === id);
  if (!it) return null;
  const branches = itemBranches();
  const base = baseRef(source);
  const refs = [base, branches.get(id)?.ref].filter((r) => r !== undefined);
  const plan = findFile(refs, "docs/plans", id);
  const review = findFile(refs, "docs/reviews", `${id}-security`) || findFile(refs, "docs/reviews", id);
  const commits = branches.get(id)
    ? (git(["log", "--format=%h|%cr|%s", `${base || "HEAD"}..${branches.get(id).ref}`]) || "")
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          const [hash, when, subject] = l.split("|");
          return { hash, when, subject };
        })
    : [];
  return { ...it, planText: plan?.text || null, reviewText: review?.text || null, commits };
}

// ---------------------------------------------------------------- http

function send(res, code, body, type = "application/json") {
  res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
  res.end(type === "application/json" ? JSON.stringify(body) : body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${HOST}`);
  const source = url.searchParams.get("source") === "worktree" ? "worktree" : "github";
  try {
    if (req.method === "GET" && url.pathname === "/") {
      return send(res, 200, fs.readFileSync(path.join(HERE, "index.html"), "utf8"), "text/html; charset=utf-8");
    }
    if (req.method === "GET" && url.pathname === "/api/board") {
      return send(res, 200, buildBoard(source));
    }
    const m = url.pathname.match(/^\/api\/item\/(CAL-\d{3,})$/i);
    if (req.method === "GET" && m) {
      const d = itemDetail(source, m[1].toUpperCase());
      return d ? send(res, 200, d) : send(res, 404, { error: "not found" });
    }
    if (req.method === "POST" && url.pathname === "/api/fetch") {
      const ok = git(["fetch", "--prune", "--quiet", "origin"], { timeout: 60_000 }) !== null;
      prCache.at = 0;
      return send(res, ok ? 200 : 502, { ok });
    }
    send(res, 404, { error: "not found" });
  } catch (err) {
    send(res, 500, { error: String(err?.message || err) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Callora factory board → http://localhost:${PORT}`);
  console.log(`Repo: ${ROOT}`);
});
