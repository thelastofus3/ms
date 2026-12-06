// Runs the tracking bench (tracking-bench.html) headless and prints accuracy per scenario and camera.
// node scripts/tracking-bench.mjs [--url http://127.0.0.1:5190] [--scenario stand] [--fps 3] [--seconds 20] [--perturb 1.5] [--save 0,10] [--out report.json] [--label name] [--display chase|off|interpolate|predict]
// Data: .runtime/tracking-bench/{room/manifest.json,room/room.spz,cameras.json} and the avatar rig in .runtime/default-avatar.
import { createServer } from "node:http";
import { createReadStream, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { chromium } from "@playwright/test";

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, i, all) => value.startsWith("--") ? [...pairs, [value.slice(2), all[i + 1]]] : pairs, []));
const runtime = resolve(import.meta.dirname, "../../../.runtime");
const server = createServer((request, response) => {
  const file = join(runtime, decodeURIComponent(new URL(request.url, "http://x").pathname));
  if (!file.startsWith(runtime) || !existsSync(file) || !statSync(file).isFile()) { response.writeHead(404, { "access-control-allow-origin": "*" }); response.end(); return; }
  response.writeHead(200, { "access-control-allow-origin": "*", "content-type": { ".json": "application/json" }[extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(response);
}).listen(0, "127.0.0.1");
await new Promise(r => server.once("listening", r));
const data = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ args: ["--use-angle=d3d11", "--enable-gpu", "--ignore-gpu-blocklist", "--enable-unsafe-swiftshader"] });
const page = await browser.newPage();
const logs = []; page.on("console", m => logs.push(`${m.type()}: ${m.text()}`)); page.on("pageerror", e => logs.push(`pageerror: ${e.message}`));
await page.goto(`${args.url || "http://127.0.0.1:5190"}/tracking-bench.html`);
await page.waitForFunction(() => document.body.dataset.ready === "1", null, { timeout: 60000 });
const options = { latency: args.latency !== undefined ? +args.latency : undefined, data: `${data}/tracking-bench`, avatar: `${data}/default-avatar`, scenario: args.scenario, fps: args.fps ? +args.fps : undefined, seconds: args.seconds ? +args.seconds : undefined,
  perturb: args.perturb !== undefined ? +args.perturb : 1.5, save: args.save ? args.save.split(",").map(Number) : undefined, cameras: args.cameras ? args.cameras.split(",") : undefined, display: args.display };
const started = Date.now();
let report;
try { report = await page.evaluate(o => window.bench(o), options); }
catch (error) { console.error(String(error).slice(0, 2000)); console.error(logs.slice(-20).join("\n")); process.exit(1); }
const out = resolve(args.out || join(runtime, "tracking-bench/reports", `${args.label || "run"}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`));
mkdirSync(resolve(out, ".."), { recursive: true });
for (const [name, url] of Object.entries(report.saved)) writeFileSync(resolve(out, "..", `${name}.jpg`), Buffer.from(url.split(",")[1], "base64"));
writeFileSync(out, JSON.stringify({ options, ...report, saved: Object.keys(report.saved) }, null, 1));
const f = (v, d = 2) => v === undefined || Number.isNaN(v) ? "  -  " : v.toFixed(d);
console.log(`avatar head joint ${report.avatarHeight.toFixed(2)} m · ${((Date.now() - started) / 1000).toFixed(0)} s · ${out}`);
console.log("scenario   output     found fresh gross mean  med   p90   bias  jitter lag    extra idsw floor");
for (const [scenario, result] of Object.entries(report.results)) for (const [output, s] of Object.entries(result.summary))
  console.log(`${scenario.padEnd(10)} ${output.padEnd(10)} ${f(s.found)}  ${f(s.fresh)}  ${f(s.gross)}  ${f(s.meanError)}  ${f(s.medianError)}  ${f(s.p90Error)}  ${f(s.bias)}  ${f(s.jitter)}   ${f(s.lag)}  ${f(s.extra)}  ${String(s.idSwitches).padStart(3)}  ${f(s.floorShare)}`);
console.log("scenario   drawn             camera Hz  fix Hz  moving Hz  lag ms  step cv  snaps  (60 frames/s; lag = newest capture to screen, exposure not included)");
for (const [scenario, result] of Object.entries(report.results)) for (const [mode, r] of Object.entries(result.display ?? {}))
  console.log(`${scenario.padEnd(10)} ${mode.padEnd(16)}  ${r.cameraHz.map(v => v.toFixed(1)).join("/").padEnd(9)}  ${f(r.fixHz, 1).padStart(5)}  ${f(r.displayHz, 1).padStart(8)}  ${f(r.displayLagMs, 0).padStart(6)}  ${f(r.stepCv)}  ${String(r.snaps ?? "-").padStart(5)}`);
await browser.close(); server.close();
