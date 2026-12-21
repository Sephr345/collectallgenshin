#!/usr/bin/env node
// Collect All Genshin — Daily Data & Asset Checker (Step 5)
// Usage:
//   node scripts/check-updates.mjs                # Full check (offline validation + live API checks)
//   node scripts/check-updates.mjs --validate-only # Fast offline validation only

import fs from "node:fs";
import path from "node:path";

const VALIDATE_ONLY = process.argv.includes("--validate-only");
const ROOT = process.cwd();
const DATA_DIR = path.join(ROOT, "data");
const CONTENT_PATH = path.join(DATA_DIR, "content.json");
const META_PATH = path.join(DATA_DIR, "meta.json");
const MEDIA_PATH = path.join(DATA_DIR, "media.json");
const REPORT_PATH = path.join(ROOT, "UPDATE_REPORT.md");

const USER_AGENT = "CollectAllGenshin-Updater/1.0 (+https://github.com/)";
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

async function fetchJson(url, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function checkUrlHead(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "HEAD",
      headers: { "User-Agent": USER_AGENT },
      signal: controller.signal,
    });
    return { url, ok: res.ok, status: res.status };
  } catch (err) {
    return { url, ok: false, status: err.name === "AbortError" ? "TIMEOUT" : err.message };
  } finally {
    clearTimeout(timer);
  }
}

function validateData(content, meta, media) {
  const errors = [];
  const warnings = [];
  const computedCounts = {};

  if (meta.storageKey !== "teyvat-ledger-v1") {
    errors.push(`storageKey mismatch in meta.json: expected "teyvat-ledger-v1", got "${meta.storageKey}"`);
  }

  for (const tab of CATEGORIES) {
    const groups = content[tab];
    if (!Array.isArray(groups)) {
      errors.push(`Missing or invalid array for category "${tab}" in data/content.json`);
      continue;
    }

    const seenIds = new Set();
    let itemCount = 0;

    for (const g of groups) {
      if (!g.id || !g.g) {
        errors.push(`Group missing id or name in "${tab}": ${JSON.stringify({ id: g.id, g: g.g })}`);
      }
      const items = g.items || [];
      for (const it of items) {
        itemCount++;
        if (!it.id || typeof it.id !== "string") {
          errors.push(`Item missing stable string id in "${tab}" / "${g.g}": ${JSON.stringify(it.n)}`);
        } else if (seenIds.has(it.id)) {
          errors.push(`Duplicate item id "${it.id}" in "${tab}"`);
        } else {
          seenIds.add(it.id);
        }
        if (!it.n || !String(it.n).trim()) {
          errors.push(`Empty item name for id "${it.id}" in "${tab}" / "${g.g}"`);
        }
      }
    }

    computedCounts[tab] = { groups: groups.length, items: itemCount };

    const metaCount = meta.counts?.[tab];
    if (!metaCount || metaCount.groups !== groups.length || metaCount.items !== itemCount) {
      warnings.push(
        `Count mismatch for "${tab}": meta.json says ${JSON.stringify(metaCount)}, live content.json has ${JSON.stringify(computedCounts[tab])}`
      );
    }
  }

  if (!Array.isArray(media.bannerKeys) || media.bannerKeys.length === 0) {
    warnings.push("data/media.json has no bannerKeys listed.");
  }

  return { errors, warnings, computedCounts };
}

async function main() {
  const today = new Date().toISOString().slice(0, 10);
  const content = readJson(CONTENT_PATH);
  const meta = readJson(META_PATH);
  const media = readJson(MEDIA_PATH);

  const report = [
    `# Collect All Genshin — Update & Asset Report`,
    ``,
    `- **Checked:** ${today}`,
    `- **Schema version:** ${meta.schemaVersion}`,
    `- **Current patch:** ${meta.patch} (${meta.patchName || ""})`,
    `- **Mode:** ${VALIDATE_ONLY ? "Offline validation only" : "Full validation + live source checks"}`,
    ``,
  ];

  // 1. Offline data integrity check
  const { errors, warnings, computedCounts } = validateData(content, meta, media);
  report.push(`## Data Integrity`);
  if (errors.length === 0) {
    report.push(`- **Status:** PASS (0 errors, ${warnings.length} warnings)`);
  } else {
    report.push(`- **Status:** FAIL (${errors.length} errors, ${warnings.length} warnings)`);
    for (const e of errors) report.push(`  - ERROR: ${e}`);
  }
  for (const w of warnings) report.push(`  - WARN: ${w}`);
  report.push(``);
  report.push(`| Category | Groups | Items |`);
  report.push(`| --- | ---: | ---: |`);
  for (const tab of CATEGORIES) {
    const c = computedCounts[tab] || { groups: 0, items: 0 };
    report.push(`| ${tab} | ${c.groups} | ${c.items} |`);
  }
  report.push(``);

  let changed = false;

  // 2. Sync meta.json counts if needed (never changes existing IDs!)
  if (errors.length === 0 && warnings.some((w) => w.startsWith("Count mismatch"))) {
    meta.counts = computedCounts;
    changed = true;
  }

  // 3. Live API & external asset checks (skipped in --validate-only mode)
  if (!VALIDATE_ONLY) {
    report.push(`## Live Source Checks`);

    // Check Project Amber avatars / weapons for new releases
    try {
      const amberAvatars = await fetchJson("https://api.ambr.top/v2/en/avatar");
      const avatarCount = Object.keys(amberAvatars?.data?.items || {}).length;
      report.push(`- **Project Amber avatars:** Reachable (${avatarCount} entries listed)`);
    } catch (err) {
      report.push(`- **Project Amber avatars:** Could not reach (${err.message})`);
    }

    try {
      const amberWeapons = await fetchJson("https://api.ambr.top/v2/en/weapon");
      const weaponCount = Object.keys(amberWeapons?.data?.items || {}).length;
      report.push(`- **Project Amber weapons:** Reachable (${weaponCount} entries listed)`);
    } catch (err) {
      report.push(`- **Project Amber weapons:** Could not reach (${err.message})`);
    }

    // Check Genshin Impact Wiki MediaWiki API for latest Version category
    try {
      const wikiUrl =
        "https://genshin-impact.fandom.com/api.php?action=query&list=allpages&apprefix=Version/&aplimit=10&format=json";
      const wikiRes = await fetchJson(wikiUrl);
      const pages = (wikiRes?.query?.allpages || []).map((p) => p.title);
      report.push(`- **Genshin Impact Wiki API:** Reachable (sample: ${pages.slice(0, 5).join(", ") || "ok"})`);
    } catch (err) {
      report.push(`- **Genshin Impact Wiki API:** Could not reach (${err.message})`);
    }

    // Check optional external asset URLs listed in data/media.json
    const assetUrls = Array.isArray(media.externalAssets) ? media.externalAssets : [];
    if (assetUrls.length > 0) {
      const results = await Promise.all(assetUrls.map((u) => checkUrlHead(u)));
      const broken = results.filter((r) => !r.ok);
      report.push(`- **External assets checked:** ${results.length} (${broken.length} broken)`);
      for (const b of broken) {
        report.push(`  - BROKEN: ${b.url} (${b.status})`);
      }
    } else {
      report.push(`- **External assets checked:** 0 explicit URLs in \`data/media.json\` (${media.bannerKeys?.length || 0} inline SVG banner keys registered)`);
    }

    report.push(``);

    // Update lastChecked date in meta.json only when data integrity passes
    if (errors.length === 0 && meta.lastChecked !== today) {
      meta.lastChecked = today;
      media.lastChecked = today;
      changed = true;
    }
  }

  if (changed && errors.length === 0) {
    fs.writeFileSync(META_PATH, JSON.stringify(meta, null, 2) + "\n", "utf8");
    fs.writeFileSync(MEDIA_PATH, JSON.stringify(media, null, 2) + "\n", "utf8");
  }

  const reportText = report.join("\n") + "\n";
  fs.writeFileSync(REPORT_PATH, reportText, "utf8");
  console.log(reportText);

  if (errors.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("Checker failed:", err);
  process.exit(1);
});