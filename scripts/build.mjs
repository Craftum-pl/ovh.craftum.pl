#!/usr/bin/env node
// Fetches OVH public catalog + availability APIs, joins them into a compact
// data.json and copies the static page into dist/.
//
// Env:
//   PREV_DATA_URL  previous data.json (URL or local path) used for "last seen" history
//                  default: https://ovh.craftum.pl/data.json
//   OVH_CACHE_DIR  if set, raw API responses are read from / written to this dir
//                  (handy for local development, never set in CI)
//   OUT_DIR        output directory, default ./dist

import { mkdir, readFile, writeFile, copyFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.resolve(process.env.OUT_DIR || path.join(ROOT, "dist"));
const CACHE_DIR = process.env.OVH_CACHE_DIR ? path.resolve(process.env.OVH_CACHE_DIR) : null;
const PREV_DATA_URL = process.env.PREV_DATA_URL ?? "https://ovh.craftum.pl/data.json";

const API = "https://eu.api.ovh.com/v1";
const SUBSIDIARIES = { PLN: "PL", EUR: "IE" };
const CATALOGS = ["eco", "baremetalServers"];
const MODES = ["default", "upfront12", "upfront24"];
const HISTORY_DAYS = 90;

// ---------------------------------------------------------------- fetching

async function fetchJson(url, { tries = 4, timeoutMs = 90_000 } = {}) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: "application/json", "user-agent": "ovh-stock-table/1.0" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
      const wait = 2 ** i * 2000;
      console.warn(`fetch failed (${i + 1}/${tries}) ${url}: ${err.message}; retry in ${wait}ms`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw lastErr;
}

async function cachedFetch(name, url) {
  const file = CACHE_DIR && path.join(CACHE_DIR, `${name}.json`);
  if (file && existsSync(file)) return JSON.parse(await readFile(file, "utf8"));
  const data = await fetchJson(url);
  if (file) {
    await mkdir(CACHE_DIR, { recursive: true });
    await writeFile(file, JSON.stringify(data));
  }
  return data;
}

async function loadPrevious() {
  if (!PREV_DATA_URL) return null;
  try {
    if (/^https?:\/\//.test(PREV_DATA_URL)) return await fetchJson(PREV_DATA_URL, { tries: 2, timeoutMs: 30_000 });
    return JSON.parse(await readFile(PREV_DATA_URL, "utf8"));
  } catch (err) {
    console.warn(`no previous data (${err.message}), starting history from scratch`);
    return null;
  }
}

// ---------------------------------------------------------------- helpers

const money = (v) => Math.round(v / 1e6) / 100; // API unit is 1e-8

function renewPrice(pricings, mode) {
  const p = pricings?.find(
    (x) => x.mode === mode && x.intervalUnit === "month" && x.capacities?.includes("renew"),
  );
  return p ? { total: money(p.price), interval: p.interval || 1 } : null;
}

function setupPrice(pricings, mode) {
  const p = pricings?.find((x) => x.mode === mode && x.capacities?.includes("installation"));
  return p ? money(p.price) : 0;
}

function guessRange(planCode) {
  const c = planCode.toLowerCase();
  if (/sk/.test(c)) return "kimsufi";
  if (/sys/.test(c)) return "soyoustart";
  if (/rise/.test(c)) return "rise";
  if (/adv/.test(c)) return "advance";
  if (/scale/.test(c)) return "scale";
  if (/hgr/.test(c)) return "hgr";
  if (/game/.test(c)) return "game";
  return "other";
}

function diskType(d) {
  const tech = (d.technology || "").toUpperCase();
  const iface = (d.interface || "").toUpperCase();
  if (iface === "NVME") return "NVMe";
  if (tech === "SSD") return "SSD";
  return "HDD";
}

function parseStorageCode(code) {
  // fallback when no product blob: e.g. softraid-2x960nvme-pcie-gen4, hardraid-12x3840sas
  const raid = code.startsWith("hardraid") ? "Hard RAID" : code.startsWith("hybrid") ? "Soft RAID" : code.startsWith("softraid") ? "Soft RAID" : "No RAID";
  const disks = [];
  for (const m of code.matchAll(/(\d+)x(\d+)(nvme|ssd|sas|sata|hdd)?/g)) {
    const t = m[3] === "nvme" ? "NVMe" : m[3] === "ssd" ? "SSD" : "HDD";
    disks.push({ n: +m[1], gb: +m[2], t });
  }
  return { raid, disks };
}

function storageInfo(code, products) {
  const blob = products.get(code)?.blobs?.technical?.storage;
  let raid, disks;
  if (blob?.disks?.length) {
    raid = blob.raidDetails?.type || blob.raid || "No RAID";
    disks = blob.disks
      .filter((d) => d.usage !== "system" || blob.disks.length === 1)
      .map((d) => ({ n: d.number || 1, gb: d.capacity || 0, t: diskType(d) }));
  } else {
    ({ raid, disks } = parseStorageCode(code));
  }
  disks = disks.filter((d) => d.gb > 0); // e.g. "noraid-0" = no data disks, only system storage
  const totalGb = disks.reduce((s, d) => s + d.n * d.gb, 0);
  const label = disks.map((d) => `${d.n}×${d.gb >= 1000 ? +(d.gb / 1000).toFixed(2) + "TB" : d.gb + "GB"} ${d.t}`).join(" + ");
  const types = [...new Set(disks.map((d) => d.t))];
  return { label, totalGb, types, raid };
}

function memoryInfo(code, products) {
  const m = products.get(code)?.blobs?.technical?.memory;
  const size = m?.size ?? +(code.match(/ram-(\d+)g/)?.[1] ?? 0);
  return {
    gb: size,
    type: m?.ramType || null,
    mhz: m?.frequency || +(code.match(/-(\d{4})(?:-|$)/)?.[1] ?? 0) || null,
    ecc: m ? !!m.ecc || /ecc/.test(code) : /ecc/.test(code),
  };
}

// ---------------------------------------------------------------- main

async function main() {
  const t0 = Date.now();
  const jobs = [cachedFetch("availabilities", `${API}/dedicated/server/datacenter/availabilities`)];
  for (const [cur, sub] of Object.entries(SUBSIDIARIES))
    for (const cat of CATALOGS)
      jobs.push(cachedFetch(`${cat}_${sub}`, `${API}/order/catalog/public/${cat}?ovhSubsidiary=${sub}`).then((d) => [cur, cat, d]));
  const [prevData, avail, ...catalogs] = await Promise.all([loadPrevious(), ...jobs]);
  console.log(`fetched in ${((Date.now() - t0) / 1000).toFixed(1)}s, ${avail.length} availability rows`);

  // per-currency lookup maps; plans/products/addons merged across catalogs
  const cat = {};
  const taxRates = {};
  for (const [cur, catName, d] of catalogs) {
    const c = (cat[cur] ??= { plans: new Map(), products: new Map(), addons: new Map(), planCat: new Map() });
    taxRates[cur] = d.locale?.taxRate ?? null;
    for (const p of d.plans) if (!c.plans.has(p.planCode)) { c.plans.set(p.planCode, p); c.planCat.set(p.planCode, catName); }
    for (const p of d.products) if (!c.products.has(p.name)) c.products.set(p.name, p);
    for (const a of d.addons) if (!c.addons.has(a.planCode)) c.addons.set(a.planCode, a);
  }
  const currencies = Object.keys(SUBSIDIARIES);

  const datacenters = [...new Set(avail.flatMap((r) => r.datacenters.map((d) => d.datacenter)))].sort();
  const dcIndex = new Map(datacenters.map((d, i) => [d, i]));
  const AV = { "1H-high": "h", "1H-low": "l", "72H": "7", unavailable: "u", unknown: "?" };

  const servers = {};
  const memory = {};
  const storage = {};
  const rows = [];
  const unmatched = new Set();

  const findAddon = (plan, family, prefix) => {
    if (!prefix) return null;
    for (const fam of plan.addonFamilies || []) {
      if (family && fam.name !== family) continue;
      const hit = fam.addons.find((a) => a === prefix || a.startsWith(prefix + "-"));
      if (hit) return hit;
    }
    return null;
  };

  // Stock feed and catalog sometimes disagree on RAM speed (ram-32g-ecc-2133 vs
  // ram-32g-ecc-2666-<plan>). Fall back to the plan's only RAM option of the same size.
  const ramKey = (s) => { const m = s.match(/^ram-(\d+)g/); return m ? +m[1] : null; };
  const findMemoryBySize = (plan, code) => {
    const size = ramKey(code);
    const opts = (plan.addonFamilies || []).find((f) => f.name === "memory")?.addons.filter((x) => ramKey(x) === size) || [];
    return opts.length === 1 ? opts[0] : null;
  };

  for (const r of avail) {
    // reference catalog for specs: first currency whose catalog knows this plan
    const ref = currencies.map((c) => cat[c]).find((c) => c.plans.has(r.planCode));
    const plan = ref?.plans.get(r.planCode);
    if (!plan) {
      unmatched.add(r.planCode);
      continue;
    }

    if (!servers[r.planCode]) {
      const prod = ref.products.get(plan.product);
      const srv = prod?.blobs?.technical?.server;
      const cpu = srv?.cpu || {};
      const bwAddons = plan.addonFamilies?.find((f) => f.name === "bandwidth");
      const bwLevel = (code) => ref.products.get(ref.addons.get(code)?.product || code)?.blobs?.technical?.bandwidth?.level ?? null;
      const bwAll = (bwAddons?.addons || []).map(bwLevel).filter(Boolean);
      // private bandwidth (vRack); kimsufi & co. have no vrack family
      const vrAddons = plan.addonFamilies?.find((f) => f.name === "vrack");
      const vrLevel = (code) => ref.products.get(ref.addons.get(code)?.product || code)?.blobs?.technical?.vrack?.level ?? null;
      const vrAll = (vrAddons?.addons || []).map(vrLevel).filter(Boolean);
      const year = plan.blobs?.commercial?.features?.find((f) => f.name === "release-year")?.value;
      servers[r.planCode] = {
        range: srv?.range || guessRange(r.planCode),
        name: plan.blobs?.commercial?.name || plan.invoiceName?.split("|")[0].trim() || r.planCode,
        cpu: [cpu.brand, cpu.model].filter(Boolean).join(" ") || prod?.description || plan.invoiceName?.split("|")[1]?.trim() || "",
        brand: cpu.brand || "",
        cores: (cpu.cores || 0) * (cpu.number || 1),
        threads: (cpu.threads || 0) * (cpu.number || 1),
        cpus: cpu.number || 1,
        ghz: cpu.frequency || null,
        boost: cpu.boost || null,
        score: cpu.score || null,
        bw: bwAddons?.default ? bwLevel(bwAddons.default) : null,
        bwMax: bwAll.length ? Math.max(...bwAll) : null,
        pbw: vrAddons?.default ? vrLevel(vrAddons.default) : null,
        pbwMax: vrAll.length ? Math.max(...vrAll) : null,
        year: year ? +year : null,
        // express order link data: catalog (= order productId), OS placeholder, regions,
        // and default values for mandatory option families other than RAM/storage
        ord: {
          pid: ref.planCat.get(r.planCode),
          os: plan.configurations?.find((x) => x.name === "dedicated_os")?.values?.[0] || "none_64.en",
          regs: plan.configurations?.find((x) => x.name === "region")?.values || [],
          opts: (plan.addonFamilies || [])
            .filter((f) => f.mandatory && !["memory", "storage", "system-storage"].includes(f.name) && f.default)
            .map((f) => f.default),
        },
      };
    }
    if (!memory[r.memory]) memory[r.memory] = memoryInfo(r.memory, ref.products);
    if (!storage[r.storage]) storage[r.storage] = storageInfo(r.storage, ref.products);
    if (r.systemStorage && !storage[r.systemStorage]) storage[r.systemStorage] = storageInfo(r.systemStorage, ref.products);

    // prices: plan + memory + storage + system storage, for every currency & commitment
    const price = {};
    const setup = {};
    let orderOpts = null; // resolved RAM/storage addon plan codes, for the order link
    for (const cur of currencies) {
      const c = cat[cur];
      const p = c.plans.get(r.planCode);
      if (!p) continue;
      const parts = [p.pricings];
      let missing = false;
      for (const [fam, code] of [["memory", r.memory], ["storage", r.storage], ["system-storage", r.systemStorage]]) {
        if (!code) continue;
        // 1) options listed on the plan, 2) addon priced in the catalog but not listed on the
        //    plan (OVH sometimes drops options from the configurator while still stocking them),
        //    also trying the base plan code for regional variants (-sgp, -syd, -mum)
        const base = r.planCode.replace(/-(sgp|syd|mum)$/, "");
        const alias = code === "noraid-0" ? "softraid-0disk" : null; // same thing, different name
        const a = findAddon(p, fam, code) || findAddon(p, null, code)
          || [`${code}-${r.planCode}`, `${code}-${base}`].find((k) => c.addons.has(k))
          || findAddon(p, fam, alias)
          || (fam === "memory" ? findMemoryBySize(p, code) : null);
        const addon = a && c.addons.get(a);
        if (!addon) { missing = true; break; }
        parts.push(addon.pricings);
        (parts.codes ??= []).push(a);
      }
      if (missing) continue;
      orderOpts ??= parts.codes || [];
      price[cur] = MODES.map((mode) => {
        let sum = 0;
        for (const pr of parts) {
          const rp = renewPrice(pr, mode);
          if (!rp) return null;
          sum += rp.total / rp.interval;
        }
        return Math.round(sum * 100) / 100;
      });
      setup[cur] = MODES.map((mode) => Math.round(parts.reduce((s, pr) => s + setupPrice(pr, mode), 0) * 100) / 100);
    }
    if (!Object.keys(price).length) unmatched.add(`${r.planCode} (no price)`);

    const a = Array(datacenters.length).fill("-");
    for (const d of r.datacenters) a[dcIndex.get(d.datacenter)] = AV[d.availability] ?? "?";

    rows.push({ id: r.fqn, p: r.planCode, m: r.memory, s: r.storage, ss: r.systemStorage || undefined, a: a.join(""), pr: price, su: setup, o: orderOpts || undefined });
  }

  // ---------------------------------------------------------------- history
  const now = Math.floor(Date.now() / 1000);
  const cutoff = now - HISTORY_DAYS * 86400;
  const prevRows = new Map();
  if (prevData?.rows && Array.isArray(prevData.datacenters)) {
    for (const r of prevData.rows) prevRows.set(r.id, { r, dcs: prevData.datacenters });
  }
  for (const r of rows) {
    const prev = prevRows.get(r.id);
    const ls = {};
    if (prev?.r.ls) for (const [dc, t] of Object.entries(prev.r.ls)) if (t >= cutoff) ls[dc] = t;
    for (let i = 0; i < datacenters.length; i++) if ("hl7".includes(r.a[i])) ls[datacenters[i]] = now;
    if (Object.keys(ls).length) r.ls = ls;
    r.fs = prev?.r.fs ?? now;
  }

  const out = {
    generatedAt: now,
    currencies,
    taxRates,
    datacenters,
    modes: ["1 month", "12 months", "24 months"],
    servers,
    memory,
    storage,
    rows,
  };

  await mkdir(OUT_DIR, { recursive: true });
  const json = JSON.stringify(out);
  await writeFile(path.join(OUT_DIR, "data.json"), json);
  await copyFile(path.join(ROOT, "src", "index.html"), path.join(OUT_DIR, "index.html"));
  await copyFile(path.join(ROOT, "src", "sw.js"), path.join(OUT_DIR, "sw.js"));
  if (existsSync(path.join(ROOT, "src", "_headers"))) await copyFile(path.join(ROOT, "src", "_headers"), path.join(OUT_DIR, "_headers"));

  const inStock = rows.filter((r) => /[hl7]/.test(r.a)).length;
  console.log(`rows: ${rows.length} (${inStock} in stock somewhere), servers: ${Object.keys(servers).length}, data.json ${(json.length / 1024).toFixed(0)} KiB`);
  if (unmatched.size) console.log(`unmatched (not in catalog / no price): ${unmatched.size}: ${[...unmatched].slice(0, 30).join(", ")}${unmatched.size > 30 ? " …" : ""}`);
  if (rows.length < 100) throw new Error(`suspiciously few rows (${rows.length}), refusing to publish`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
