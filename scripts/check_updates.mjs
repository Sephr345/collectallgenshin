#!/usr/bin/env node
/**
 * Collect All Genshin — Automated Data Validator & Upstream Update Checker
 * Zero external dependencies (Node.js 20+).
 *
 * Flags:
 *   --validate-only  Skip network calls; validate data/*.json + HTML syntax only.
 *   --check-media    Run lightweight HEAD checks on external media hosts in data/media.json.
 *   --write-meta     Update data/meta.json lastChecked/counts if validation passes.
 */

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ROOT = process.cwd();
const DATA_DIR = path.join(ROOT, "data");
const REPORT_DIR = path.join(ROOT, "reports");
const REPORT_PATH = path.join(REPORT_DIR, "update-report.md");

const ARGS = new Set(process.argv.slice(2));
const VALIDATE_ONLY = ARGS.has("--validate-only");
const CHECK_MEDIA = ARGS.has("--check-media");
const WRITE_META = ARGS.has("--write-meta");

const CATEGORIES = [
  "achievements",
  "quests",
  "recipes",
  "books",
  "music",
  "furnishings",
  "viewpoints",
];

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function setGhOutput(key, value) {
  const outFile = process.env.GITHUB_OUTPUT;
  if (outFile) {
    fs.appendFileSync(outFile, `${key}=${String(value)}\n`, "utf8");
  }
}

function compareVersions(a, b) {
  const pa = String(a || "0").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0").split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function fetchJson(url, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        "User-Agent": "CollectAllGenshin-UpdateBot/1.0 (+https://github.com)",
        Accept: "application/json",
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function validateDataAndHtml() {
  const errors = [];
  const warnings = [];

  const metaPath = path.join(DATA_DIR, "meta.json");
  const contentPath = path.join(DATA_DIR, "content.json");
  const mediaPath = path.join(DATA_DIR, "media.json");

  for (const p of [metaPath, contentPath, mediaPath]) {
    if (!fs.existsSync(p)) errors.push(`Missing required file: ${path.relative(ROOT, p)}`);
  }
  if (errors.length) return { errors, warnings, meta: null, content: null, media: null, counts: {} };

  const meta = readJson(metaPath);
  const content = readJson(contentPath);
  const media = readJson(mediaPath);

  // Protect saves forever — never allow changing the storage key
  if (meta.storageKey !== "teyvat-ledger-v1") {
    errors.push(`storageKey changed to "${meta.storageKey}" (must stay "teyvat-ledger-v1")`);
  }

  // Validate every category for missing IDs, duplicates, and empty names
  const counts = {};
  let comingSoonCount = 0;
  for (const tab of CATEGORIES) {
    const groups = content[tab];
    if (!Array.isArray(groups)) {
      errors.push(`data/content.json missing array category "${tab}"`);
      continue;
    }
    const seenIds = new Set();
    let itemCount = 0;
    for (const grp of groups) {
      if (!grp.id || !grp.g) {
        errors.push(`[${tab}] Group missing id or g: ${JSON.stringify(grp).slice(0, 80)}`);
      }
      const items = grp.items || [];
      for (const it of items) {
        itemCount++;
        if (!it.id) {
          errors.push(`[${tab}] Item in "${grp.g}" missing explicit stable id`);
        } else if (seenIds.has(it.id)) {
          errors.push(`[${tab}] Duplicate item id "${it.id}" in "${grp.g}"`);
        } else {
          seenIds.add(it.id);
        }
        if (!it.n || !String(it.n).trim()) {
          errors.push(`[${tab}] Empty item name for id "${it.id || "?"}" in "${grp.g}"`);
        }
        if (it.comingSoon || it.status === "coming_soon") {
          comingSoonCount++;
        }
      }
    }
    counts[tab] = { groups: groups.length, items: itemCount };

    const expected = meta.counts?.[tab]?.items;
    if (typeof expected === "number" && expected !== itemCount) {
      warnings.push(
        `[${tab}] Item count is ${itemCount} (meta.json says ${expected}). Verify additions and update meta.json.`
      );
    }
  }

  // Validate Desktop & Mobile HTML files if present in repo root
  for (const htmlName of ["index.html", "mobile.html"]) {
    const htmlPath = path.join(ROOT, htmlName);
    if (!fs.existsSync(htmlPath)) continue;
    const html = fs.readFileSync(htmlPath, "utf8");
    const size = Buffer.byteLength(html, "utf8");
    if (!html.includes('var LS = "teyvat-ledger-v1";')) {
      errors.push(`[${htmlName}] Missing expected storage key "teyvat-ledger-v1"`);
    }
    const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    const jsonIdx = scripts.findIndex((s) => s.trim().startsWith("{"));
    if (jsonIdx === -1) {
      errors.push(`[${htmlName}] Embedded fallback JSON script not found`);
    } else {
      try {
        JSON.parse(scripts[jsonIdx]);
      } catch (e) {
        errors.push(`[${htmlName}] Invalid embedded JSON: ${e.message}`);
      }
      if (scripts[jsonIdx + 1]) {
        try {
          new vm.Script(scripts[jsonIdx + 1]);
        } catch (e) {
          errors.push(`[${htmlName}] Main script syntax error: ${e.message}`);
        }
      }
    }
    console.log(`[validate] ${htmlName}: ${(size / 1048576).toFixed(2)} MB — syntax OK`);
  }

  return { errors, warnings, meta, content, media, counts, comingSoonCount };
}

async function checkUpstreamSources(meta) {
  const findings = [];
  let detectedPatch = meta.patch || "0";

  // 1. Check Genshin Impact Wiki recent changes for new version pages
  try {
    const wikiUrl =
      "https://genshin-impact.fandom.com/api.php?action=query&list=recentchanges&rcnamespace=0&rclimit=25&rcprop=title|timestamp&format=json";
    const wiki = await fetchJson(wikiUrl);
    const changes = wiki?.query?.recentchanges || [];
    const patchHits = [];
    for (const ch of changes) {
      const m = String(ch.title || "").match(/\bVersion\/(\d+\.\d+)\b/i);
      if (m) {
        patchHits.push({ title: ch.title, ver: m[1], timestamp: ch.timestamp });
        if (compareVersions(m[1], detectedPatch) > 0) detectedPatch = m[1];
      }
    }
    findings.push({
      source: "Genshin Impact Wiki",
      ok: true,
      note: patchHits.length
        ? `Recent version edits: ${[...new Set(patchHits.map((p) => p.title))].join(", ")}`
        : `Reachable (${changes.length} recent page edits checked; no newer Version/* page found)`,
    });
  } catch (e) {
    findings.push({ source: "Genshin Impact Wiki", ok: false, note: `Skipped (${e.message})` });
  }

  // 2. Check Project Amber / Yatta API reachability & latest character list count
  try {
    const yatta = await fetchJson("https://gi.yatta.moe/api/v2/en/avatar");
    const items = yatta?.data?.items ? Object.values(yatta.data.items) : [];
    findings.push({
      source: "Yatta API (gi.yatta.moe)",
      ok: true,
      note: `Reachable (${items.length} avatar records returned)`,
    });
  } catch (e) {
    findings.push({ source: "Yatta API (gi.yatta.moe)", ok: false, note: `Skipped (${e.message})` });
  }

  // 3. Optional media host HEAD check
  const mediaChecks = [];
  if (CHECK_MEDIA && fs.existsSync(path.join(DATA_DIR, "media.json"))) {
    const media = readJson(path.join(DATA_DIR, "media.json"));
    for (const host of media.externalHosts || []) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      try {
        const res = await fetch(`https://${host}/`, { method: "HEAD", signal: ctrl.signal });
        mediaChecks.push(`- \`${host}\`: HTTP ${res.status}`);
      } catch (e) {
        mediaChecks.push(`- \`${host}\`: unreachable (${e.message})`);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  return { findings, detectedPatch, mediaChecks };
}

async function main() {
  const today = new Date().toISOString().slice(0, 10);
  console.log("=== Collect All Genshin — Update Checker ===");
  console.log(`Mode: ${VALIDATE_ONLY ? "validate-only" : "full check"} | Date: ${today}`);

  const { errors, warnings, meta, counts, comingSoonCount } = validateDataAndHtml();
  if (errors.length) {
    console.error("\nVALIDATION FAILED:");
    for (const err of errors) console.error("  [ERROR]", err);
    process.exit(1);
  }

  console.log("\n[validate] data/*.json PASSED (0 duplicate IDs, 0 empty names, storageKey locked)");
  for (const [tab, c] of Object.entries(counts)) {
    console.log(`  - ${tab}: ${c.groups} groups, ${c.items} items`);
  }
  if (comingSoonCount > 0) {
    console.log(`  - comingSoon entries flagged: ${comingSoonCount}`);
  }
  if (warnings.length) {
    console.warn("\nWARNINGS:");
    for (const w of warnings) console.warn("  [WARN]", w);
  }

  if (WRITE_META && meta) {
    meta.lastChecked = today;
    meta.counts = counts;
    fs.writeFileSync(path.join(DATA_DIR, "meta.json"), JSON.stringify(meta, null, 2) + "\n", "utf8");
    console.log(`[write-meta] Updated data/meta.json (lastChecked=${today})`);
  }

  if (VALIDATE_ONLY) {
    setGhOutput("has_report", "false");
    setGhOutput("has_changes", "false");
    return;
  }

  const { findings, detectedPatch, mediaChecks } = await checkUpstreamSources(meta);
  const patchUpgrade = compareVersions(detectedPatch, meta.patch) > 0;

  console.log("\nUpstream source checks:");
  for (const f of findings) {
    console.log(`  - ${f.source}: ${f.ok ? "OK" : "SKIP"} — ${f.note}`);
  }

  const shouldWriteReport = patchUpgrade || warnings.length > 0 || comingSoonCount > 0 || CHECK_MEDIA;
  if (shouldWriteReport) {
    fs.mkdirSync(REPORT_DIR, { recursive: true });
    const lines = [
      `# Collect All Genshin — Daily Update Check (${today})`,
      "",
      `- **Current patch in \`data/meta.json\`:** ${meta.patch} (${meta.patchName || ""})`,
      `- **Latest detected patch:** ${detectedPatch}${patchUpgrade ? " **(NEW PATCH DETECTED)**" : " (up to date)"}`,
      `- **Storage key verified:** \`${meta.storageKey}\``,
      `- **Coming soon entries:** ${comingSoonCount}`,
      "",
      "## Dataset Counts",
      ...Object.entries(counts).map(([tab, c]) => `- **${tab}**: ${c.groups} groups, ${c.items} items`),
      "",
      "## Upstream Sources",
      ...findings.map((f) => `- **${f.source}**: ${f.note}`),
    ];
    if (warnings.length) {
      lines.push("", "## Warnings", ...warnings.map((w) => `- ${w}`));
    }
    if (mediaChecks.length) {
      lines.push("", "## Media Host Checks", ...mediaChecks);
    }
    lines.push(
      "",
      "## PR Review Checklist",
      "- [ ] Confirm any new patch entries keep explicit stable IDs (never regenerate existing IDs).",
      "- [ ] Leave unreleased patch items marked `\"status\": \"coming_soon\"` / `\"comingSoon\": true` until release day.",
      "- [ ] Flip `comingSoon` to `false` on launch day and confirm `data/meta.json` patch version matches.",
      "- [ ] Run `node scripts/check-updates.mjs --validate-only` before merging."
    );
    fs.writeFileSync(REPORT_PATH, lines.join("\n") + "\n", "utf8");
    console.log(`\n[report] Wrote ${path.relative(ROOT, REPORT_PATH)}`);
  }

  setGhOutput("has_report", String(shouldWriteReport));
  setGhOutput("has_changes", String(patchUpgrade || warnings.length > 0));
  setGhOutput("detected_patch", detectedPatch);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});