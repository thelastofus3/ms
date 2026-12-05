import { useEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "../Icon";
import { chapterAt, chapters, createFilm, duration, type Film } from "./film";
import "./about.css";

type Card = { headline: string; body: string; hud: (string | [string, number, string?])[] };
// Film captions per chapter (index matches `chapters`, intro and outro have their own).
const cards: Record<string, Card> = {
  capture: { headline: "Film the room once.", body: "A phone video or a set of photos. Up to 24 clips, 20 minutes together, walked like a slow lap.", hud: [["frames ", 900, " max"], "clips 1–24 · same lens", "upload → queue → GPU"] },
  reconstruct: { headline: "Points become a place.", body: "COLMAP finds every camera, dense depth fills the gaps, Splatfacto trains the Gaussians.", hud: ["SfM poses · SIFT / LightGlue", "PatchMatch depth → collision", "Splatfacto · gsplat"] },
  calibrate: { headline: "Level. Scaled. Real.", body: "The floor is found under the cameras, metric scale comes from how high a phone is carried.", hud: ["floor plane · RANSAC", ["carry height ", 145, " cm"], "walking area · start point"] },
  walk: { headline: "Step inside.", body: "WASD in the browser, at eye height, with collisions built from the depth maps.", hud: ["three.js + Spark splats", "Rapier capsule · 0.2 m", "true metric scale"] },
  track: { headline: "The room sees you.", body: "Webcams locate themselves in the scan. People appear where they stand, fused across cameras.", hud: [["cameras per room ≤ ", 16], "MediaPipe pose · ~0.3 s/frame", "fusion → person:N"] },
  avatar: { headline: "And you can be in it.", body: "One walk-around video becomes a photographic 3D avatar that follows a tracked person's pose.", hud: [["views ", 24], "masks · train · skeleton · rig", "experimental"] },
};
const letters = (text: string) => [...text].map((ch, i) => <span key={i} data-i={i}>{ch === " " ? " " : ch}</span>);
const next = (i: number) => i + 1 < chapters.length ? chapters[i + 1].at : duration;

function FilmOverlay() {
  return <div className="film-overlay">
    <div className="film-wipe" data-wipe />
    <div className="film-chrome film-brand" data-in="5" data-out="52.4"><Icon name="cube" />Digital Studio</div>
    <div className="film-chrome film-index" data-index />
    <div className="film-chrome film-timecode"><i />REC <span data-timecode>00:00:00</span></div>
    <div className="film-title">
      <h2 data-in="0.9" data-out="4.7" data-kind="letters">{letters("Digital Studio")}</h2>
      <p data-in="2.1" data-out="4.7">Real rooms. Real people. One browser.</p>
    </div>
    {chapters.map((chapter, i) => {
      const card = cards[chapter.id]; if (!card) return null;
      const a = chapter.at, b = next(i) - 0.2;
      return <div key={chapter.id} className="film-card">
        <div className="film-tag" data-in={a + 0.25} data-out={b}><b>{String(i).padStart(2, "0")}</b>{chapter.label}<span className="film-tag-bar"><span data-in={a} data-out={next(i)} data-kind="bar" /></span></div>
        <h3 data-in={a + 0.35} data-out={b} data-kind="letters">{letters(card.headline)}</h3>
        <p data-in={a + 0.9} data-out={b}>{card.body}</p>
        <ul className="film-hud">{card.hud.map((line, k) => typeof line === "string"
          ? <li key={k} data-in={a + 1.3 + k * 0.4} data-out={b} data-kind="type" data-text={line} />
          : <li key={k} data-in={a + 1.3 + k * 0.4} data-out={b} data-kind="count" data-text={line[0]} data-to={line[1]} data-suffix={line[2] ?? ""} />)}</ul>
      </div>;
    })}
    <span className="film-label" data-in="23.6" data-out="28.2" data-anchor="-1.55,0.05,-1.35">floor · levelled</span>
    <span className="film-label" data-in="24.9" data-out="28.2" data-anchor="-1.85,0.2,0">3.00 m</span>
    <span className="film-label warm" data-in="25.7" data-out="28.2" data-anchor="1.25,1.62,0.95">1.45 m</span>
    <span className="film-label ok" data-in="26.6" data-out="28.6" data-anchor="1.0,0.06,1.42">walking area</span>
    <span className="film-label" data-in="36.2" data-out="44.2" data-anchor="-1.9,2.5,-1.5">camera 1</span>
    <span className="film-label" data-in="36.4" data-out="44.2" data-anchor="1.95,2.45,1.55">camera 2</span>
    <span className="film-label person" data-in="37.0" data-out="44.2" data-anchor="0,2,0" data-person="0">person:1</span>
    <span className="film-label person warm" data-in="37.6" data-out="44.2" data-anchor="0,2,0" data-person="1">person:2</span>
    <span className="film-label warm" data-in="45.8" data-out="48.8" data-anchor="1.35,2.35,0">24 views</span>
    <div className="film-keys" data-in="28.7" data-out="35.3">{["w", "a", "s", "d"].map(k => <kbd key={k} data-key={k}>{k.toUpperCase()}</kbd>)}</div>
    <div className="film-crosshair" data-in="28.9" data-out="35.1" />
    <div className="film-title outro">
      <h2 data-in="53.4" data-out="58.4" data-kind="letters">{letters("Digital Studio")}</h2>
      <p data-in="54.5" data-out="58.4">Capture · Reconstruct · Walk · Track · Avatar</p>
    </div>
  </div>;
}

/** The film with its player controls; `capture` renders it bare and exposes `window.__film` for frame-by-frame export. */
export function FilmPlayer({ capture = false }: { capture?: boolean }) {
  const stage = useRef<HTMLDivElement>(null), canvasHost = useRef<HTMLDivElement>(null), overlay = useRef<HTMLDivElement>(null), fill = useRef<HTMLSpanElement>(null), clock = useRef<HTMLSpanElement>(null);
  const film = useRef<Film | null>(null), time = useRef(0), playing = useRef(!capture), dirty = useRef(true);
  const [isPlaying, setPlaying] = useState(!capture), [chapter, setChapter] = useState(0), [failed, setFailed] = useState(false);
  const seek = (t: number) => { time.current = Math.max(0, Math.min(duration - 0.001, t)); dirty.current = true; };
  const toggle = (value = !playing.current) => { playing.current = value; setPlaying(value); };
  useEffect(() => {
    const created = createFilm(canvasHost.current!, overlay.current!, { capture });
    if (!created) { setFailed(true); return; }
    film.current = created;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced && !capture) { time.current = 19.9; toggle(false); }
    if (capture) { (window as unknown as { __film: unknown }).__film = { duration, seek: (t: number) => created.seek(t) }; created.seek(0); }
    let frame = 0, last = performance.now(), visible = true, shownChapter = -1;
    const loop = (now: number) => {
      const delta = Math.min(0.1, (now - last) / 1000); last = now;
      if (playing.current && visible && !document.hidden) { time.current += delta; if (time.current >= duration) time.current = 0; dirty.current = true; }
      if (dirty.current) {
        dirty.current = false; created.seek(time.current);
        if (fill.current) fill.current.style.transform = `scaleX(${time.current / duration})`;
        if (clock.current) clock.current.textContent = `${Math.floor(time.current / 60)}:${String(Math.floor(time.current % 60)).padStart(2, "0")}`;
        const c = chapterAt(time.current); if (c !== shownChapter) { shownChapter = c; setChapter(c); }
      }
      frame = requestAnimationFrame(loop);
    };
    if (!capture) frame = requestAnimationFrame(loop);
    const observer = new ResizeObserver(() => { created.resize(); dirty.current = true; if (capture) created.seek(time.current); }); observer.observe(canvasHost.current!);
    const watcher = new IntersectionObserver(entries => { visible = entries.some(entry => entry.isIntersecting); }); watcher.observe(stage.current!);
    return () => { cancelAnimationFrame(frame); observer.disconnect(); watcher.disconnect(); created.dispose(); film.current = null; };
  }, [capture]);
  const scrub = (event: React.PointerEvent<HTMLDivElement>) => { const box = event.currentTarget.getBoundingClientRect(); seek((event.clientX - box.left) / box.width * duration); };
  return <div className={`film${capture ? " capture" : ""}`}>
    <div className="film-stage" ref={stage} onClick={() => !capture && toggle()} onKeyDown={event => { if (event.key === " " || event.key === "k") { event.preventDefault(); toggle(); } else if (event.key === "ArrowRight") seek(time.current + 5); else if (event.key === "ArrowLeft") seek(time.current - 5); }} tabIndex={capture ? undefined : 0} aria-label="About Digital Studio, a 58 second animated film. Space plays or pauses.">
      <div className="film-canvas" ref={canvasHost} />
      <div ref={overlay}><FilmOverlay /></div>
      {failed && <p className="film-fallback">This animation needs WebGL, which is not available in this browser.</p>}
      {!capture && !isPlaying && !failed && <span className="film-play-big" aria-hidden="true"><Icon name="play" /></span>}
    </div>
    {!capture && <div className="film-controls">
      <button type="button" onClick={() => toggle()} aria-label={isPlaying ? "Pause" : "Play"}><Icon name={isPlaying ? "pause" : "play"} /></button>
      <span className="film-clock"><span ref={clock}>0:00</span> / {Math.floor(duration / 60)}:{String(duration % 60).padStart(2, "0")}</span>
      <div className="film-track" onPointerDown={event => { event.currentTarget.setPointerCapture(event.pointerId); scrub(event); }} onPointerMove={event => { if (event.buttons) scrub(event); }}>
        <span className="film-track-fill" ref={fill} />
        {chapters.map((c, i) => <button type="button" key={c.id} style={{ left: `${c.at / duration * 100}%`, width: `${(next(i) - c.at) / duration * 100}%` }} aria-current={chapter === i || undefined} onPointerDown={event => event.stopPropagation()} onClick={() => { seek(c.at + 0.01); toggle(true); }}>{c.label}</button>)}
      </div>
      <button type="button" onClick={() => stage.current?.requestFullscreen?.()} aria-label="Full screen"><Icon name="expand" /></button>
    </div>}
  </div>;
}

const steps: { icon: Parameters<typeof Icon>[0]["name"]; title: string; text: ReactNode }[] = [
  { icon: "camera", title: "Capture", text: "Walk the room with a phone: one video, several clips or photos. A finished Gaussian PLY can be imported instead." },
  { icon: "cube", title: "Reconstruct", text: "A GPU worker recovers the camera poses (COLMAP), builds dense depth for collisions and trains Splatfacto Gaussians." },
  { icon: "layers", title: "Calibrate", text: "Floor, scale, walking area and start point are proposed automatically and can be adjusted in Room setup." },
  { icon: "eye", title: "Walk", text: "The room opens in the browser at real scale. Move with WASD; walls and furniture stop you." },
  { icon: "users", title: "Track", text: "Webcams locate themselves against the reconstruction and place the people they see into the room, live." },
  { icon: "person", title: "Avatar", text: "Experimental: a walk-around video of a person becomes a rigged photographic avatar that can stand in for them." },
];
const stack = [
  ["Browser", "React 19 · Vite · three.js · Spark splats · Rapier physics · MediaPipe pose · face-api"],
  ["Room API", "Java 21 · Spring Boot · PostgreSQL · S3 storage (MinIO) · JWT sessions, roles and quotas"],
  ["GPU worker", "COLMAP · PatchMatch depth · nerfstudio Splatfacto · gsplat · ALIKED + LightGlue"],
  ["Avatars", "Multi-view masks · per-scene Gaussians · skeleton and skinning into a browser rig"],
];
const numbers = [["16", "cameras per room, fused into one set of people"], ["~0.3 s", "per frame for live pose detection in the browser"], ["1.1°", "floor tilt error on an imported PLY, 0.6 % scale"], ["~30 min", "to build an avatar from a 40 s 720p video"]];

export function About({ signedIn }: { signedIn: boolean }) {
  return <main className="about">
    <header className="about-hero">
      <span className="about-eyebrow">About</span>
      <h1>A room you can walk into, <em>and the people in it.</em></h1>
      <p>Digital Studio turns a phone video of a real room into a photorealistic 3D space in the browser, calibrated to real size, and fills it with the people that cameras see there right now.</p>
    </header>
    <FilmPlayer />
    <section className="about-steps" aria-labelledby="about-how">
      <h2 id="about-how">How it works</h2>
      <ol>{steps.map((step, i) => <li key={step.title}><span className="about-step-icon"><Icon name={step.icon} /></span><small>{String(i + 1).padStart(2, "0")}</small><h3>{step.title}</h3><p>{step.text}</p></li>)}</ol>
    </section>
    <section className="about-numbers" aria-label="Measured">
      {numbers.map(([value, label]) => <div key={label}><strong>{value}</strong><span>{label}</span></div>)}
    </section>
    <section className="about-stack" aria-labelledby="about-stack">
      <h2 id="about-stack">Under the hood</h2>
      <dl>{stack.map(([name, parts]) => <div key={name}><dt>{name}</dt><dd>{parts}</dd></div>)}</dl>
    </section>
    <section className="about-limits" aria-labelledby="about-limits">
      <h2 id="about-limits">Honest limits</h2>
      <ul>
        <li>Avatars are experimental: they need a slow, well-lit walk-around and frontal views to be recognisable.</li>
        <li>A person seen by one camera only as a box is placed from a standing assumption; people lying down are not handled well.</li>
        <li>Reconstruction needs a GPU worker; without one, rooms come from imported Gaussian PLY files.</li>
      </ul>
    </section>
    <footer className="about-cta"><a className="workspace-action" href="#pipelines">{signedIn ? "Open the pipelines" : "Sign in to start"} <span aria-hidden="true">→</span></a></footer>
  </main>;
}
