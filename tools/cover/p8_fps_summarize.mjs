// Summariser for the P8/F1-F6 headless A/B. Reads per-run JSON, prints
// per-arm medians with min..max ranges, paired per-pair deltas and a sign test.
// usage: node tools/cover/p8_fps_summarize.mjs <dir> <filename-prefix>
//   e.g. node tools/cover/p8_fps_summarize.mjs runs p8_
import fs from "node:fs";
import path from "node:path";

const dir = process.argv[2] || "runs";
const prefix = process.argv[3] || "";
const files = fs.readdirSync(dir).filter((f) => f.startsWith(prefix) && f.endsWith(".json")).sort();
const runs = files.map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));

const med = (a) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const r1 = (v) => (v == null ? null : Math.round(v * 10) / 10);
const pick = (r) => ({
  ok: r.ok,
  load: r.host ? r.host.loadavg[0] : null,
  menuPerSec: r.menu ? r.menu.perSec : null,
  menuGapP95: r.menu && r.menu.gaps ? r.menu.gaps.p95 : null,
  entryMs: r.entry ? r.entry.ms : null,
  entryPerSec: r.entry ? r.entry.perSec : null,
  entryGapP95: r.entry && r.entry.gaps ? r.entry.gaps.p95 : null,
  entryGapMax: r.entry && r.entry.gaps ? r.entry.gaps.max : null,
  entryLongest: r.entry && r.entry.longtasks.length ? r.entry.longtasks[0].d : null,
  matchPerSec: r.match ? r.match.perSec : null,
  matchGapP50: r.match && r.match.gaps ? r.match.gaps.p50 : null,
  matchGapP95: r.match && r.match.gaps ? r.match.gaps.p95 : null,
  matchGapMax: r.match && r.match.gaps ? r.match.gaps.max : null,
  matchCallsPerSec: r.rates && r.rates.match ? r.rates.match.callsPerSec : null,
  matchAudioPerSec: r.rates && r.rates.match ? r.rates.match.audioCallbacksPerSec : null,
  matchTimerTicks: r.rates && r.rates.match ? r.rates.match.timerTicksPerSec : null,
  nested: r.nested ? JSON.stringify(r.nested) : null,
  audioEnd: r.scene && r.scene.audio ? r.scene.audio.callbacksFired : null,
  markers: r.marks ? `${r.marks.entryT0}->${r.marks.finalNow}` : null,
  notes: r.notes && r.notes.length ? r.notes.join("; ") : "",
  error: r.error ? String(r.error).slice(0, 120) : "",
});

const byArm = new Map();
for (const r of runs) {
  const arm = (r.arm || "?").replace(/_?\d+$/, "");
  if (!byArm.has(arm)) byArm.set(arm, []);
  byArm.get(arm).push(r);
}

const fields = ["menuPerSec", "entryMs", "entryPerSec", "entryGapMax", "matchPerSec",
  "matchGapP50", "matchGapP95", "matchGapMax", "matchCallsPerSec", "matchAudioPerSec", "load"];

for (const [arm, list] of byArm) {
  console.log(`\n=== ${arm} (n=${list.length}, ok=${list.filter((r) => r.ok).length}) ===`);
  const picked = list.map(pick);
  for (const f of fields) {
    const vals = picked.map((p) => p[f]).filter((v) => v != null);
    if (!vals.length) continue;
    console.log(`  ${f.padEnd(18)} median ${String(r1(med(vals))).padStart(7)}  [${r1(Math.min(...vals))} .. ${r1(Math.max(...vals))}]`);
  }
  for (const p of picked) {
    if (!p.ok || p.notes) console.log(`   ! ${p.notes || p.error}`);
  }
}

// Paired comparison: run i of arm A against run i of arm B (strict alternation).
const arms = [...byArm.keys()];
if (arms.length === 2) {
  const [A, B] = arms;
  const pa = byArm.get(A).map(pick);
  const pb = byArm.get(B).map(pick);
  const pairs = Math.min(pa.length, pb.length);
  console.log(`\n=== paired ${A} -> ${B} (n=${pairs}) ===`);
  for (const f of ["entryMs", "matchPerSec", "matchGapP95", "matchGapMax", "menuPerSec", "matchAudioPerSec"]) {
    const diffs = [];
    for (let i = 0; i < pairs; i++) {
      if (pa[i][f] == null || pb[i][f] == null) continue;
      diffs.push(Math.round((pb[i][f] - pa[i][f]) * 10) / 10);
    }
    if (!diffs.length) continue;
    const pos = diffs.filter((d) => d > 0).length;
    console.log(`  ${f.padEnd(18)} deltas [${diffs.join(", ")}]  median ${r1(med(diffs))}  ${pos}/${diffs.length} positive`);
  }
}

console.log("\n=== per-run ===");
for (const r of runs) {
  const p = pick(r);
  console.log([r.arm, p.ok ? "ok" : "FAIL", `load=${p.load}`, `menu=${p.menuPerSec}`,
    `entry=${p.entryMs}ms/${p.entryPerSec}ps/max${p.entryGapMax}`,
    `match=${p.matchPerSec}ps p95=${p.matchGapP95} max=${p.matchGapMax}`,
    `calls=${p.matchCallsPerSec}`, `audio=${p.matchAudioPerSec}`, `ticks=${p.matchTimerTicks}`,
    p.notes].filter(Boolean).join(" | "));
}
