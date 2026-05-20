// Chase Start — client app.
//
// Data flow:
//   /events?class=<classKey>  (SSE)
//     → "tick"       : { serverNow }              — EMA-smoothed clock offset
//     → "startlist"  : { revision, pps, classConfig, teams, source, dbState }
//     → "dbstate"    : { dbState: { secondary, cacheOnly } }
//     → "classes"    : { classConfig, pps, dbState }  (lobby connect)
//
// Render model (PLAN §5 fallback "B" — variable-rate fixed-row-height):
//   Teams are sorted by startTimeMs and packed at fixed row height — row i is
//   at worldY = i × rowH, no overlaps, no time-proportional gaps. The
//   container scrolls toward a target Y derived from the current time:
//   the row whose startTime has most-recently arrived should sit at NOW_LINE.
//   Between two consecutive teams, the container linearly interpolates in
//   time. Scroll speed is capped at MAX_PPS_MULT × baseline_pps so the
//   container "catches up" smoothly through clusters without blurring.
//
// Horn: scheduled via AudioContext.currentTime when a row enters the upcoming
//   window; fires at the team's true startTimeMs regardless of where its row
//   currently sits visually. Fallback synth used if /horn.wav is missing.

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);

const NOW_LINE_Y = 260;          // matches --now-y in styles.css
const ROW_H = computeRowHeight(); // matches --row-h
const STORAGE_KEY = "chaseStart.selectedClass";
const PLAY_HORN_AT_OFFSET_S = 0;  // schedule horn exactly at row start
// Max scroll speed expressed as a multiplier of the configured baseline pps.
// 2× lets the container catch up across short gaps / clusters without
// turning into an unreadable blur.
const MAX_PPS_MULT = 2;
// Past this many seconds after a row's start, gray it out.
const STALE_AFTER_S = 5;

const STATE = {
  classKey: null,
  classLabel: null,
  classes: [],
  pps: 30,
  imminentThresholdS: 5,    // server can override via classes/startlist event
  teams: [],              // sorted by startTimeMs ascending; index = worldY/rowH
  rows: new Map(),        // bib -> { team, el, index, hornScheduled, hornSourceNode, lastTextSec }
  source: "live",
  dbState: { secondary: false, cacheOnly: false },
  // EMA-smoothed offset = serverNow - Date.now(). Initial null until first tick.
  clockOffset: 0,
  clockOffsetSeeded: false,
  es: null,
  connected: false,
  connBannerTimer: null,
  audio: null,
  hornBuffer: null,
  pollEpochMs: null,
  // Scroll state — container Y in world coords. Steps toward targetY each
  // frame capped at maxSpeed pixels/second.
  containerY: null,
  lastFrameMs: null,
};

init().catch((e) => console.error(e));

async function init() {
  startBigClock();
  bindUi();
  bootSse();
  startRenderLoop();
}

// -------- SSE wiring -------------------------------------------------------

function bootSse() {
  // URL ?class= wins, then localStorage, then lobby.
  const want =
    params.get("class") || localStorage.getItem(STORAGE_KEY) || "";
  if (want) selectClass(want);
  else openLobby();
}

function selectClass(classKeyOrLabel) {
  closeEs();
  STATE.classKey = null;
  STATE.classLabel = null;
  STATE.teams = [];
  rebuildRows();
  connect(`/events?class=${encodeURIComponent(classKeyOrLabel)}`);
}

function openLobby() {
  closeEs();
  STATE.classKey = null;
  STATE.classLabel = null;
  STATE.teams = [];
  rebuildRows();
  connect(`/events`);
}

function connect(url) {
  const es = new EventSource(url);
  STATE.es = es;
  STATE.connected = false;
  hideConn();

  es.onopen = () => {
    if (STATE.es !== es) return;
    STATE.connected = true;
    hideConn();
  };
  es.onerror = () => {
    if (STATE.es !== es) return;
    STATE.connected = false;
    scheduleConnBanner();
    // EventSource closes permanently on 4xx (e.g. ?class=unknown). Recover
    // by dropping the stale persisted choice and re-opening the lobby.
    if (es.readyState === EventSource.CLOSED && url.includes("?class=")) {
      localStorage.removeItem(STORAGE_KEY);
      const u = new URL(location.href);
      u.searchParams.delete("class");
      history.replaceState(null, "", u.toString());
      openLobby();
    }
  };
  es.onmessage = (ev) => {
    if (STATE.es !== es) return;
    if (!STATE.connected) {
      STATE.connected = true;
      hideConn();
    }
    let p;
    try {
      p = JSON.parse(ev.data);
    } catch {
      return;
    }
    handleEvent(p);
  };
}

function closeEs() {
  if (STATE.es) {
    STATE.es.close();
    STATE.es = null;
  }
}

function handleEvent(p) {
  if (typeof p.serverNow === "number") {
    updateClockOffset(p.serverNow);
  }
  if (p.type === "tick") return;
  if (p.type === "startlist") {
    STATE.classKey = p.classKey;
    STATE.classLabel = p.classLabel;
    STATE.classes = p.classConfig || STATE.classes;
    STATE.pps = p.pps || STATE.pps;
    if (typeof p.imminentThresholdS === "number")
      STATE.imminentThresholdS = p.imminentThresholdS;
    STATE.teams = Array.isArray(p.teams) ? p.teams : [];
    STATE.source = p.source || "live";
    STATE.pollEpochMs = p.polledAt || null;
    if (p.dbState) STATE.dbState = { ...STATE.dbState, ...p.dbState };
    localStorage.setItem(STORAGE_KEY, p.classKey);
    syncUrlClassParam(p.classKey);
    rebuildRows();
    renderTopbar();
    renderBanners();
    return;
  }
  if (p.type === "dbstate") {
    if (p.dbState) STATE.dbState = { ...STATE.dbState, ...p.dbState };
    renderBanners();
    return;
  }
  if (p.type === "classes") {
    STATE.classes = p.classConfig || [];
    if (typeof p.pps === "number") STATE.pps = p.pps;
    if (typeof p.imminentThresholdS === "number")
      STATE.imminentThresholdS = p.imminentThresholdS;
    if (p.dbState) STATE.dbState = { ...STATE.dbState, ...p.dbState };
    renderTopbar();
    renderBanners();
    return;
  }
}

function updateClockOffset(serverNow) {
  const sample = serverNow - Date.now();
  if (!STATE.clockOffsetSeeded) {
    STATE.clockOffset = sample;
    STATE.clockOffsetSeeded = true;
  } else {
    // EMA — gentle smoothing keeps the displayed second stable while still
    // tracking real drift over minutes.
    const ALPHA = 0.15;
    STATE.clockOffset = STATE.clockOffset * (1 - ALPHA) + sample * ALPHA;
  }
}

function nowMs() {
  return Date.now() + STATE.clockOffset;
}

function syncUrlClassParam(key) {
  const u = new URL(location.href);
  if (u.searchParams.get("class") !== key) {
    u.searchParams.set("class", key);
    history.replaceState(null, "", u.toString());
  }
}

// -------- rows: build, sort, schedule horn --------------------------------

function rebuildRows() {
  // Cancel scheduled horns from previous list.
  for (const r of STATE.rows.values()) {
    if (r.hornSourceNode) {
      try { r.hornSourceNode.stop(); } catch { /* already stopped */ }
    }
  }
  STATE.rows.clear();

  const world = $("rows-world");
  world.innerHTML = "";

  // Stable sort by startTime then bib so same-second clusters are tightly
  // packed in a deterministic order. STATE.teams is mutated in place — that's
  // fine, the SSE payload is already a fresh array.
  STATE.teams.sort((a, b) => {
    if (a.startTimeMs !== b.startTimeMs) return a.startTimeMs - b.startTimeMs;
    return String(a.bib).localeCompare(String(b.bib), undefined, { numeric: true });
  });

  STATE.teams.forEach((t, i) => {
    const el = makeRowEl(t);
    el.style.transform = `translateY(${i * ROW_H}px)`;
    world.appendChild(el);
    STATE.rows.set(t.bib, {
      team: t,
      el,
      index: i,
      lastTextSec: null,
      hornScheduled: false,
      hornSourceNode: null,
    });
  });

  // Re-snap the container Y to the new target so existing rows don't jump
  // visually after a poll diff.
  STATE.containerY = computeTargetContainerY(nowMs());
}

// The container's "target" Y in world coords for time t — the Y that puts
// the row whose start has most-recently arrived at NOW_LINE_Y, interpolating
// linearly between consecutive teams over the gap between their start times.
function computeTargetContainerY(t) {
  const teams = STATE.teams;
  if (teams.length === 0) return 0;
  // Find the highest index whose startTime <= t. Linear scan; cheap for ≤500.
  let i = -1;
  for (let k = 0; k < teams.length; k++) {
    if (teams[k].startTimeMs <= t) i = k;
    else break;
  }
  if (i < 0) {
    // No team has started yet. Park so team[0] is just-below NOW so the
    // operator sees the queue waiting (instead of a blank screen at the very
    // top of the world). One row of look-ahead is enough.
    return -ROW_H;
  }
  if (i >= teams.length - 1) {
    // Past the last team — keep scrolling at baseline so the last row
    // continues to slide upward off-screen.
    return i * ROW_H;
  }
  const cur = teams[i];
  const next = teams[i + 1];
  const gap = next.startTimeMs - cur.startTimeMs;
  const frac = gap > 0 ? Math.min(1, (t - cur.startTimeMs) / gap) : 1;
  return (i + frac) * ROW_H;
}

function makeRowEl(t) {
  const el = document.createElement("div");
  el.className = "row";
  el.dataset.bib = String(t.bib);
  el.innerHTML = `
    <div class="countdown" data-cd>—</div>
    <div class="bib">${escapeHtml(t.bib)}</div>
    <div class="team-block">
      <div class="team">${escapeHtml(t.teamName || "—")}</div>
      <div class="runner">${escapeHtml(t.runnerFull || "—")}</div>
    </div>
    <div class="start-time">${formatHMS(new Date(t.startTimeMs))}</div>
  `;
  return el;
}

// -------- render loop ------------------------------------------------------

function startRenderLoop() {
  const tick = () => {
    const t = nowMs();
    const frameDt = STATE.lastFrameMs == null ? 0 : (t - STATE.lastFrameMs) / 1000;
    STATE.lastFrameMs = t;

    // Variable-rate scroll: step container Y toward target Y, capped at
    // MAX_PPS_MULT × pps so dense clusters catch up smoothly.
    if (STATE.containerY == null) {
      STATE.containerY = computeTargetContainerY(t);
    } else {
      const targetY = computeTargetContainerY(t);
      const diff = targetY - STATE.containerY;
      const maxStep = STATE.pps * MAX_PPS_MULT * frameDt;
      if (frameDt === 0 || Math.abs(diff) <= maxStep) {
        STATE.containerY = targetY;
      } else {
        STATE.containerY += Math.sign(diff) * maxStep;
      }
    }
    const containerOffset = NOW_LINE_Y - STATE.containerY;
    $("rows-world").style.transform = `translateY(${containerOffset}px)`;

    // Per-row text + classes + DOM removal of rows scrolled off the top.
    // Every frame — internal dedupe (lastTextSec + classList.toggle no-op)
    // keeps writes cheap. Per-second gating used to live here but caused
    // GO to appear up to ~1 s late when startTime was mid-second.
    for (const e of [...STATE.rows.values()]) {
      // Remove only when the row is clearly above the viewport, with a
      // buffer of one row's height so we don't yank one that's still about
      // to be visible during a slow tick.
      const visibleY = e.index * ROW_H + containerOffset;
      if (visibleY < -ROW_H * 2) {
        e.el.remove();
        STATE.rows.delete(e.team.bib);
        continue;
      }

      const remainingMs = e.team.startTimeMs - t;
      updateCountdownText(e, remainingMs);
      e.el.classList.toggle("stale", remainingMs < -STALE_AFTER_S * 1000);
      e.el.classList.toggle(
        "imminent",
        remainingMs > 0 && remainingMs <= STATE.imminentThresholdS * 1000,
      );
      e.el.classList.toggle(
        "starting",
        remainingMs <= 0 && remainingMs > -STALE_AFTER_S * 1000,
      );

      if (!e.hornScheduled && remainingMs <= 5000) {
        scheduleHorn(e);
      }
    }

    // Big clock in the empty state.
    if (STATE.teams.length === 0) renderEmptyClock(t);

    const empty = $("empty");
    empty.hidden = STATE.teams.length > 0;

    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function updateCountdownText(e, remainingMs) {
  const cd = e.el.querySelector("[data-cd]");
  if (!cd) return;
  if (remainingMs > 0) {
    const sec = Math.ceil(remainingMs / 1000);
    if (e.lastTextSec === sec) return;
    e.lastTextSec = sec;
    cd.textContent = String(sec);
    cd.classList.remove("go", "post");
  } else if (remainingMs > -1000) {
    if (e.lastTextSec === 0) return;
    e.lastTextSec = 0;
    cd.textContent = "GO";
    cd.classList.add("go");
    cd.classList.remove("post");
  } else {
    const sec = Math.floor(remainingMs / 1000); // -1, -2, ...
    if (e.lastTextSec === sec) return;
    e.lastTextSec = sec;
    cd.textContent = String(sec);
    cd.classList.add("post");
    cd.classList.remove("go");
  }
}

function renderEmptyClock(t) {
  const d = new Date(t);
  $("empty-clock").textContent = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// -------- topbar / banners ------------------------------------------------

function renderTopbar() {
  $("class-btn-label").textContent = STATE.classLabel || "Välj klass";
  const list = $("class-list");
  list.innerHTML = "";
  for (const c of STATE.classes) {
    const li = document.createElement("li");
    li.textContent = c.label;
    li.setAttribute("role", "option");
    li.setAttribute("data-key", c.key);
    if (c.key === STATE.classKey) li.setAttribute("aria-selected", "true");
    li.addEventListener("click", () => {
      closeClassPicker();
      selectClass(c.key);
    });
    list.appendChild(li);
  }
  // Update refresh-btn title to show last-poll timestamp.
  const btn = $("refresh-btn");
  if (STATE.pollEpochMs) {
    const d = new Date(STATE.pollEpochMs);
    btn.title = `Uppdatera nu — senaste hämtning ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } else {
    btn.title = "Uppdatera nu";
  }
}

function renderBanners() {
  $("banner-secondary").hidden = !STATE.dbState.secondary;
  $("banner-cache").hidden = !STATE.dbState.cacheOnly;
}

// -------- UI bindings -----------------------------------------------------

function bindUi() {
  $("class-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    // First user gesture → unlock AudioContext (PLAN §7).
    ensureAudio();
    const list = $("class-list");
    if (list.hidden) openClassPicker();
    else closeClassPicker();
  });
  document.addEventListener("click", (e) => {
    if (!$("class-list").hidden && !e.target.closest(".class-picker")) {
      closeClassPicker();
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeClassPicker();
  });

  $("refresh-btn").addEventListener("click", () => {
    ensureAudio();
    const btn = $("refresh-btn");
    btn.classList.add("spinning");
    fetch("/refresh", { method: "POST" })
      .catch(() => {})
      .finally(() => setTimeout(() => btn.classList.remove("spinning"), 600));
  });

  $("test-sound-btn").addEventListener("click", async () => {
    const btn = $("test-sound-btn");
    btn.classList.add("active");
    await ensureAudio();
    playHornNow();
    setTimeout(() => btn.classList.remove("active"), 600);
  });

  // Any click anywhere also tries the audio unlock (cheap insurance).
  document.addEventListener("pointerdown", () => ensureAudio(), { once: false });
}

function openClassPicker() {
  $("class-list").hidden = false;
  $("class-btn").setAttribute("aria-expanded", "true");
}

function closeClassPicker() {
  $("class-list").hidden = true;
  $("class-btn").setAttribute("aria-expanded", "false");
}

// -------- horn -------------------------------------------------------------

async function ensureAudio() {
  if (STATE.audio) {
    if (STATE.audio.state === "suspended") {
      try { await STATE.audio.resume(); } catch { /* user-gesture required */ }
    }
    updateAudioLockBadge();
    return STATE.audio;
  }
  try {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    STATE.audio = new Ctor();
    if (STATE.audio.state === "suspended") {
      try { await STATE.audio.resume(); } catch { /* ignored */ }
    }
    // Load /horn.wav lazily — fall back to synth if it's missing.
    fetch("/horn.wav")
      .then((r) => (r.ok ? r.arrayBuffer() : null))
      .then((buf) => (buf ? STATE.audio.decodeAudioData(buf) : null))
      .then((decoded) => {
        if (decoded) STATE.hornBuffer = decoded;
      })
      .catch(() => { /* synth fallback */ });
  } catch {
    STATE.audio = null;
  }
  updateAudioLockBadge();
  return STATE.audio;
}

function updateAudioLockBadge() {
  const locked = !STATE.audio || STATE.audio.state !== "running";
  $("audio-locked").hidden = !locked;
}

function scheduleHorn(entry) {
  entry.hornScheduled = true;
  const ctx = STATE.audio;
  if (!ctx || ctx.state !== "running") return;

  const t = nowMs();
  const msUntilStart = entry.team.startTimeMs - t;
  if (msUntilStart < -100) return; // already started, don't fire late

  const when = ctx.currentTime + Math.max(0, msUntilStart / 1000) + PLAY_HORN_AT_OFFSET_S;
  entry.hornSourceNode = playHornAt(when);
}

// Fire the horn (or synth) at AudioContext time `when`. Returns the source
// node so callers can cancel it via .stop(). Used by both scheduleHorn (for
// real teams) and the test-sound button.
function playHornAt(when) {
  const ctx = STATE.audio;
  if (!ctx || ctx.state !== "running") return null;
  if (STATE.hornBuffer) {
    const src = ctx.createBufferSource();
    src.buffer = STATE.hornBuffer;
    src.connect(ctx.destination);
    src.start(when);
    src.stop(when + 0.5);
    return src;
  }
  // Synth fallback: 0.5 s 440 Hz square burst with quick envelope.
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "square";
  osc.frequency.value = 440;
  gain.gain.setValueAtTime(0.0001, when);
  gain.gain.exponentialRampToValueAtTime(0.5, when + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, when + 0.5);
  osc.connect(gain).connect(ctx.destination);
  osc.start(when);
  osc.stop(when + 0.5);
  return osc;
}

function playHornNow() {
  const ctx = STATE.audio;
  if (!ctx || ctx.state !== "running") return null;
  return playHornAt(ctx.currentTime);
}

// -------- big-clock topbar updater ----------------------------------------

function startBigClock() {
  setInterval(() => {
    const d = new Date(nowMs());
    $("clock-hh").textContent = pad(d.getHours());
    $("clock-mm").textContent = pad(d.getMinutes());
    $("clock-ss").textContent = pad(d.getSeconds());
  }, 250);
}

// -------- connection banner ----------------------------------------------

function scheduleConnBanner() {
  if (STATE.connBannerTimer) return;
  STATE.connBannerTimer = setTimeout(() => {
    $("connection").hidden = false;
    STATE.connBannerTimer = null;
  }, 5000);
}

function hideConn() {
  if (STATE.connBannerTimer) {
    clearTimeout(STATE.connBannerTimer);
    STATE.connBannerTimer = null;
  }
  $("connection").hidden = true;
}

// -------- helpers ---------------------------------------------------------

function computeRowHeight() {
  // Mirrors the CSS clamp(40px, 4.5vh, 70px) on --row-h.
  const vh = window.innerHeight || 1920;
  return Math.max(40, Math.min(70, vh * 0.045));
}

function formatHMS(d) {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function pad(n) {
  return String(n).padStart(2, "0");
}

function escapeHtml(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
