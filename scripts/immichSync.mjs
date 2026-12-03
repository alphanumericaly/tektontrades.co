#!/usr/bin/env node
// Pulls Immich albums into the site's image folders.
//
//   npm run photos                    sync every site album
//   npm run photos -- 1064            sync only job album 1064
//   npm run photos -- web/glossary    sync only that album
//   npm run photos -- --dry-run       show what would change, write nothing
//   npm run photos -- --force 1064    let the album replace photos that were placed by hand
//
// Settings come from .env in the project root (never committed):
//   IMMICH_URL=http://immich.local:2283
//   IMMICH_API_KEY=...            key from the Tekton Immich account
//   IMMICH_SIZE=preview           "preview" (web-sized, default) or "original"
//
// Which albums are picked up, by album name:
//
//   "1064" or "1064 walnut shelf"  -> static/images/portfolio/1064/
//        Album cover becomes hero.jpg; the rest are numbered 1, 2, 3... oldest first.
//
//   "web/glossary", "web/landingpage", "web/about", ...  -> static/images/<name>/
//   "web/gallery/coops", "web/gallery/furniture", ...    -> assets/images/gallery/static/<name>/
//        Files keep a readable name so pages can point at them: the photo's Immich
//        description if it has one ("dovetail joint" -> dovetail-joint.jpg), otherwise
//        its upload filename. PNG/GIF/WebP/SVG are copied as-is (keeps transparency).
//
// Anything else in the Immich account is ignored.

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATE_FILE = path.join(ROOT, "scripts", "immich-sync-state.json");

const args = process.argv.slice(2);
const DRY = args.includes("--dry-run");
const FORCE = args.includes("--force");
const only = args.filter((a) => !a.startsWith("--"));

const BASE = (process.env.IMMICH_URL || "").replace(/\/+$/, "").replace(/\/api$/, "");
const KEY = process.env.IMMICH_API_KEY;
const SIZE = (process.env.IMMICH_SIZE || "preview").toLowerCase();

if (!BASE || !KEY) {
  console.error("Missing IMMICH_URL or IMMICH_API_KEY. Put them in .env in the project root.");
  process.exit(1);
}
if (!["preview", "original"].includes(SIZE)) {
  console.error(`IMMICH_SIZE must be "preview" or "original", got "${SIZE}".`);
  process.exit(1);
}

async function api(route, init = {}) {
  const res = await fetch(`${BASE}/api${route}`, {
    ...init,
    headers: { "x-api-key": KEY, Accept: "application/json", ...(init.headers || {}) },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`${init.method || "GET"} ${route} -> ${res.status} ${body.slice(0, 200)}`);
  }
  return res;
}

async function albumAssets(albumId) {
  const album = await (await api(`/albums/${albumId}`)).json();
  let assets = album.assets;
  if (!Array.isArray(assets) || (assets.length === 0 && album.assetCount > 0)) {
    // Newer Immich versions may not include assets on the album; ask search instead.
    assets = [];
    let page = 1;
    while (page) {
      const res = await api("/search/metadata", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ albumIds: [albumId], page, size: 1000 }),
      });
      const data = (await res.json()).assets;
      assets.push(...data.items);
      page = data.nextPage ? Number(data.nextPage) : 0;
    }
  }
  return { album, assets };
}

const EXT_BY_TYPE = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/avif": ".avif",
};

const KEEP_ORIGINAL = new Set(["image/png", "image/gif", "image/webp", "image/svg+xml"]);
EXT_BY_TYPE["image/svg+xml"] = ".svg";

async function download(asset, via) {
  const route = via === "original" ? `/assets/${asset.id}/original` : `/assets/${asset.id}/thumbnail?size=preview`;
  const res = await api(route, { headers: { Accept: "*/*" } });
  const type = (res.headers.get("content-type") || "").split(";")[0].trim();
  const ext = EXT_BY_TYPE[type];
  if (!ext) {
    throw new Error(
      `"${asset.originalFileName}" came back as ${type || "unknown type"}, which browsers can't show. Use IMMICH_SIZE=preview.`,
    );
  }
  return { ext, data: Buffer.from(await res.arrayBuffer()) };
}

function slugify(text) {
  return String(text)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Album name -> where it goes. Returns null for albums that aren't for the site.
function targetFor(albumName) {
  const name = (albumName || "").trim();
  const job = /^(\d{3,})\b/.exec(name);
  if (job) {
    return { key: job[1], mode: "numbered", dir: path.join(ROOT, "static", "images", "portfolio", job[1]) };
  }
  const web = /^web\/(.+)$/i.exec(name);
  if (!web) return null;
  const parts = web[1].split("/").map(slugify).filter(Boolean);
  if (!parts.length) return null;
  const key = `web/${parts.join("/")}`;
  if (parts[0] === "gallery") {
    return { key, mode: "named", dir: path.join(ROOT, "assets", "images", "gallery", "static", ...parts.slice(1)) };
  }
  return { key, mode: "named", dir: path.join(ROOT, "static", "images", ...parts) };
}

async function listFiles(dir) {
  try {
    return (await fs.readdir(dir)).filter((f) => !f.startsWith("."));
  } catch {
    return [];
  }
}

async function syncAlbum(summary, target, state) {
  const { key, mode, dir } = target;
  const { album, assets } = await albumAssets(summary.id);
  const prev = state[key]; // { files: { "<slot>": { id, checksum, via, file } } }
  const existing = await listFiles(dir);
  const ours = new Set(prev ? Object.values(prev.files).map((f) => f.file) : []);

  if (mode === "numbered" && !prev && existing.length && !FORCE) {
    console.log(`  ${key}: skipped - folder already has ${existing.length} file(s) not placed by this script. Re-run with --force ${key} to replace them.`);
    return;
  }

  const images = assets
    .filter((a) => a.type === "IMAGE" && !a.isTrashed)
    .sort((a, b) => String(a.fileCreatedAt).localeCompare(String(b.fileCreatedAt)));
  if (!images.length) {
    console.log(`  ${key}: album is empty, nothing to do.`);
    return;
  }

  // slots: [file name without extension, asset, how to download it]
  const slots = [];
  if (mode === "numbered") {
    const cover = images.find((a) => a.id === album.albumThumbnailAssetId) || images[0];
    slots.push(["hero", cover, SIZE]);
    let n = 1;
    for (const a of images) if (a !== cover) slots.push([String(n++), a, SIZE]);
  } else {
    const taken = new Map();
    for (const a of images) {
      const described = slugify(a.exifInfo?.description || a.description || "");
      const slot = described || slugify(path.parse(a.originalFileName || a.id).name) || a.id;
      if (taken.has(slot)) {
        console.log(`    note: "${a.originalFileName}" and "${taken.get(slot)}" would both be "${slot}"; skipping the first. Give one a different description in Immich.`);
        continue;
      }
      taken.set(slot, a.originalFileName);
      slots.push([slot, a, KEEP_ORIGINAL.has(a.originalMimeType) ? "original" : SIZE]);
    }
  }

  const next = { files: {} };
  let fetched = 0;
  let kept = 0;
  let blocked = 0;

  if (!DRY) await fs.mkdir(dir, { recursive: true });

  for (const [slot, asset, via] of slots) {
    const old = prev?.files[slot];
    if (old && old.id === asset.id && old.checksum === asset.checksum && old.via === via && existing.includes(old.file)) {
      next.files[slot] = old;
      kept++;
      continue;
    }
    if (mode === "named" && !FORCE) {
      // Don't overwrite a file someone placed by hand under the same name.
      const clash = existing.find((f) => path.parse(f).name === slot && !ours.has(f));
      if (clash) {
        console.log(`    note: ${clash} already exists and wasn't placed by this script; left alone (--force to replace).`);
        blocked++;
        continue;
      }
    }
    if (DRY) {
      console.log(`    would write ${slot}.*  <- ${asset.originalFileName}`);
      next.files[slot] = { id: asset.id, checksum: asset.checksum, via, file: `${slot}.?` };
      fetched++;
      continue;
    }
    const { ext, data } = await download(asset, via);
    const file = `${slot}${ext}`;
    await fs.writeFile(path.join(dir, file), data);
    next.files[slot] = { id: asset.id, checksum: asset.checksum, via, file };
    fetched++;
    if (old && old.file !== file) console.log(`    note: ${old.file} is now ${file}; update any page that points at it.`);
    if (slot === "hero" && ext !== ".jpg") {
      console.log(`    note: hero saved as ${file}; update the "image:" line in job-${key}.md to match.`);
    }
  }

  // Remove leftovers. Normally only files this script wrote earlier. A forced first
  // takeover of a job folder clears the hand-placed photos too.
  const wanted = new Set(Object.values(next.files).map((f) => f.file));
  const candidates = mode === "numbered" && !prev && FORCE ? existing : [...ours];
  let removed = 0;
  for (const file of new Set(candidates)) {
    if (wanted.has(file) || !existing.includes(file)) continue;
    if (DRY) {
      // in a dry run we don't know new extensions yet; only report slots that are gone
      if (path.parse(file).name in next.files) continue;
      console.log(`    would remove ${file}`);
    } else await fs.rm(path.join(dir, file));
    removed++;
  }

  if (!DRY) state[key] = next;
  const where = path.relative(ROOT, dir);
  console.log(
    `  ${key} -> ${where}: ${slots.length} photo(s) - ${fetched} ${DRY ? "to download" : "downloaded"}, ${kept} unchanged, ${removed} ${DRY ? "to remove" : "removed"}` +
      (blocked ? `, ${blocked} left alone` : ""),
  );
}

async function main() {
  let state = {};
  try {
    state = JSON.parse(await fs.readFile(STATE_FILE, "utf8"));
  } catch {}

  const albums = await (await api("/albums")).json();
  const shared = await (await api("/albums?shared=true")).json().catch(() => []);
  const byId = new Map([...albums, ...shared].map((a) => [a.id, a]));

  const wantedKeys = only.map((o) => o.toLowerCase().replace(/\/+$/, ""));
  const jobs = new Map();
  for (const album of byId.values()) {
    const target = targetFor(album.albumName);
    if (!target) continue;
    if (wantedKeys.length && !wantedKeys.includes(target.key) && !wantedKeys.includes(target.key.replace(/^web\//, ""))) continue;
    if (jobs.has(target.key)) {
      console.log(`  ${target.key}: more than one album maps here; using "${jobs.get(target.key).album.albumName}", ignoring "${album.albumName}".`);
      continue;
    }
    jobs.set(target.key, { album, target });
  }

  if (!jobs.size) {
    console.log(only.length ? `No album found for: ${only.join(", ")}` : 'No site albums found. Name albums with a job number ("1064") or "web/<folder>".');
    return;
  }

  console.log(`${DRY ? "Dry run - " : ""}syncing ${jobs.size} album(s), photos at ${SIZE} size`);
  let failed = 0;
  for (const [key, { album, target }] of [...jobs].sort()) {
    try {
      await syncAlbum(album, target, state);
    } catch (err) {
      failed++;
      console.error(`  ${key}: FAILED - ${err.message}`);
    }
  }

  if (!DRY) await fs.writeFile(STATE_FILE, JSON.stringify(state, null, 2) + "\n");
  if (failed) process.exit(1);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
