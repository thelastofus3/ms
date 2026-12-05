// Renders the About film to MP4 frame by frame: node scripts/render-about-film.mjs [--url http://127.0.0.1:5173] [--out film.mp4] [--fps 30] [--size 1920x1080] [--stills 3,12,40]
// Needs a running web app (Vite or the Docker web) and ffmpeg on PATH. --stills writes PNGs of those seconds instead of a video.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { chromium } from "@playwright/test";

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, i, all) => value.startsWith("--") ? [...pairs, [value.slice(2), all[i + 1]]] : pairs, []));
const url = `${args.url || "http://127.0.0.1:5173"}/#about?render=1`, fps = +(args.fps || 30), [width, height] = (args.size || "1920x1080").split("x").map(Number);
const browser = await chromium.launch({ args: ["--use-angle=d3d11", "--enable-gpu", "--ignore-gpu-blocklist", "--enable-unsafe-swiftshader"] });
const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
await page.goto(url);
await page.waitForFunction(() => window.__film && document.fonts.status === "loaded", null, { timeout: 60000 });
const duration = await page.evaluate(() => window.__film.duration);
const shot = async t => { await page.evaluate(time => window.__film.seek(time), t); return page.screenshot({ type: "png" }); };
if (args.stills) {
  for (const t of args.stills.split(",").map(Number)) { const file = `${args.out || "film"}-${String(t).replace(".", "_")}.png`; writeFileSync(file, await shot(t)); console.log(file); }
} else {
  const out = args.out || "about-film.mp4", total = Math.round(duration * fps);
  const ffmpeg = spawn("ffmpeg", ["-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", String(fps), "-c:v", "png", "-i", "-", "-c:v", "libx264", "-preset", "slow", "-crf", "17", "-pix_fmt", "yuv420p", "-movflags", "+faststart", out], { stdio: ["pipe", "inherit", "inherit"] });
  const started = Date.now();
  for (let frame = 0; frame < total; frame++) {
    const png = await shot(frame / fps);
    if (!ffmpeg.stdin.write(png)) await new Promise(resolve => ffmpeg.stdin.once("drain", resolve));
    if (frame % (fps * 2) === 0) console.log(`frame ${frame}/${total} · ${((Date.now() - started) / 1000).toFixed(0)} s`);
  }
  ffmpeg.stdin.end(); await new Promise(resolve => ffmpeg.on("close", resolve)); console.log(out);
}
await browser.close();
