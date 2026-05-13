// ---------- DOM refs ----------
const chat = document.getElementById("chat");
const userInput = document.getElementById("userInput");
const sendBtn = document.getElementById("sendBtn");
const snapInput = document.getElementById("snapItem");
const listInput = document.getElementById("uploadList");
const clearBtn = document.getElementById("clearBtn");
const previewBox = document.getElementById("previewBox");
const previewImg = document.getElementById("previewImg");
const closePrev = document.getElementById("closePreview");

const resultsEl = document.getElementById("results");
const resultMeta = document.getElementById("resultMeta");

const navPath = document.getElementById("navPath");
const navMarker = document.getElementById("navMarker");
const navList = document.getElementById("navList");
const navHint = document.getElementById("navHint");
const aisleEls = document.querySelectorAll("#aisles .aisle");

// ---------- Chat helpers ----------
function addMessage(text, who = "ai", { typing = false } = {}) {
  const div = document.createElement("div");
  div.className = `msg ${who}` + (typing ? " typing" : "");
  div.innerHTML = `<div class="bubble">${text}</div>`;
  chat.appendChild(div);
  chat.scrollTop = chat.scrollHeight;
  return div;
}

function thinking() {
  return addMessage("Thinking", "ai", { typing: true });
}

// ---------- Main flow ----------
async function handleUserText(text) {
  if (!text.trim()) return;
  addMessage(escapeHtml(text), "user");
  const t = thinking();

  // Simulate AI latency
  await wait(500);

  const intent = AI.parseIntent(text);
  const results = AI.searchItems(intent);
  const reply = AI.buildSuggestion(intent, results);

  t.remove();
  addMessage(reply, "ai");
  renderResults(intent, results);
}

function renderResults(intent, results) {
  resultsEl.innerHTML = "";
  if (!results.length) {
    resultsEl.innerHTML = `<div class="empty">No matches for "${escapeHtml(intent.keywords.join(", "))}". Try a different word.</div>`;
    resultMeta.textContent = "No matches";
    return;
  }

  let total = 0;
  results.forEach((group) => {
    group.matches.forEach((p) => {
      total++;
      const stock = AI.stockLabel(p.stock);
      const aisle = AISLES[p.aisle];
      const card = document.createElement("div");
      card.className = "item-card";
      card.innerHTML = `
        <div>
          <div class="title">${escapeHtml(p.name)}</div>
          <div class="brand">by ${escapeHtml(p.brand)}</div>
          <div class="meta">
            <span class="${stock.cls}">● ${stock.text}</span>
            <span>📍 ${p.aisle} · ${aisle.name}</span>
          </div>
        </div>
        <div class="price">$${p.price.toFixed(2)}</div>
        <button class="nav-btn" data-id="${p.id}">🧭 Navigate to this item</button>
      `;
      card
        .querySelector(".nav-btn")
        .addEventListener("click", () => navigateTo(p));
      resultsEl.appendChild(card);
    });
  });
  resultMeta.textContent = `${total} item${total > 1 ? "s" : ""} found`;
}

// ---------- Navigation on map ----------
// Tracks the shopper's current position on the map. Starts at the entrance,
// then updates to the last aisle they navigated to so subsequent routes
// start from where they are now instead of always from the entrance.
let currentLocation = { ...ENTRANCE };
let atEntrance = true;

// Walkable corridor lanes (gaps between shelves). Shelves occupy
// x: 30-100, 120-190, 210-280, 300-370 and y: 40-120, 160-240, 280-360,
// so corridors run along the lines below.
const V_LANES = [20, 110, 200, 290, 380]; // vertical aisle corridors (x)
const H_LANES = [25, 140, 260, 380]; // horizontal cross corridors (y)

function nearest(lanes, v) {
  let best = lanes[0];
  for (const l of lanes) if (Math.abs(l - v) < Math.abs(best - v)) best = l;
  return best;
}

// Snap a point that's inside a shelf to the closest walkable corridor point.
// Returns { x, y } sitting on the nearest vertical lane at the same height.
function accessPoint(p) {
  return { x: nearest(V_LANES, p.x), y: p.y };
}

// Build a corridor-following route from -> to. Both endpoints are first
// pulled out to the nearest vertical corridor, then we travel along
// horizontal/vertical lanes (Manhattan style) so the line never cuts
// through a shelf.
function buildRoute(from, to) {
  const a = accessPoint(from); // step out of shelf into corridor
  const b = accessPoint(to); // corridor point next to destination shelf

  const pts = [from, a];

  if (a.x !== b.x) {
    // Pick a horizontal corridor to cross between the two vertical lanes.
    // Prefer one between the two y values; otherwise the closest to `to`.
    const between = H_LANES.filter(
      (h) => h >= Math.min(a.y, b.y) - 1 && h <= Math.max(a.y, b.y) + 1,
    );
    const crossY = (between.length ? between : H_LANES).reduce(
      (best, h) => (Math.abs(h - b.y) < Math.abs(best - b.y) ? h : best),
      H_LANES[0],
    );

    pts.push({ x: a.x, y: crossY });
    pts.push({ x: b.x, y: crossY });
  }

  pts.push(b);
  pts.push(to); // step from corridor to the shelf face
  return pts;
}

function pointsToPath(pts) {
  return pts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x} ${p.y}`).join(" ");
}

// Sample a polyline into evenly spaced points so the route can be
// "drawn" dot-by-dot, GPS-style.
function sampleLine(pts, spacing = 10) {
  const out = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i],
      b = pts[i + 1];
    const dx = b.x - a.x,
      dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    const steps = Math.max(1, Math.round(len / spacing));
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      out.push({ x: a.x + dx * t, y: a.y + dy * t });
    }
  }
  out.push(pts[pts.length - 1]);
  return out;
}

// Animation state: a token lets us cancel any in-flight reveal when a
// new navigation request comes in.
const SVG_NS = "http://www.w3.org/2000/svg";
const storeMap = document.getElementById("storeMap");
const walkBtn = document.getElementById("walkBtn");
const walkInfo = document.getElementById("walkInfo");
let navDotsGroup = null;
let dotEls = []; // <circle> elements for each route sample, in order
let currentSamples = []; // route point samples for the active route
let currentProduct = null; // destination product for the active route
let animToken = 0;
let walkToken = 0;
let walkState = "idle"; // 'idle' | 'walking' | 'paused' | 'arrived'
let walkIndex = 0; // current sample index of the user marker

function clearDots() {
  if (navDotsGroup) navDotsGroup.remove();
  navDotsGroup = document.createElementNS(SVG_NS, "g");
  navDotsGroup.setAttribute("id", "navDots");
  storeMap.insertBefore(navDotsGroup, navMarker);
  dotEls = [];
}

// Quickly draws the full route as a trail of dots so the user can see
// where they're going to walk before pressing Start Walking.
function drawRoute(samples, onDone) {
  const myToken = ++animToken;
  clearDots();
  navPath.setAttribute("d", ""); // hide the static dashed path
  navMarker.setAttribute("cx", samples[0].x);
  navMarker.setAttribute("cy", samples[0].y);

  let i = 0;
  const stepMs = 25; // fast pre-draw
  function tick() {
    if (myToken !== animToken) return;
    if (i >= samples.length) {
      if (onDone) onDone();
      return;
    }
    const p = samples[i];
    const c = document.createElementNS(SVG_NS, "circle");
    c.setAttribute("cx", p.x);
    c.setAttribute("cy", p.y);
    c.setAttribute("r", 2.5);
    c.setAttribute("class", "nav-dot");
    navDotsGroup.appendChild(c);
    requestAnimationFrame(() => c.classList.add("show"));
    dotEls.push(c);
    i++;
    setTimeout(tick, stepMs);
  }
  tick();
}

// Approx pixel-to-meters scale on the map (rough — enough for a demo).
const PX_PER_METER = 12;
function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}
function remainingMeters(fromIdx) {
  let d = 0;
  for (let i = fromIdx; i < currentSamples.length - 1; i++) {
    d += dist(currentSamples[i], currentSamples[i + 1]);
  }
  return d / PX_PER_METER;
}

// Look ahead a short distance to see if a turn is coming up.
function upcomingTurn(idx) {
  const lookAhead = 4; // samples (~40 px ahead)
  const a = currentSamples[idx];
  const b =
    currentSamples[Math.min(idx + lookAhead, currentSamples.length - 1)];
  const c =
    currentSamples[Math.min(idx + lookAhead * 2, currentSamples.length - 1)];
  if (!a || !b || !c) return null;
  const v1x = b.x - a.x,
    v1y = b.y - a.y;
  const v2x = c.x - b.x,
    v2y = c.y - b.y;
  // cross product sign tells us turn direction
  const cross = v1x * v2y - v1y * v2x;
  if (Math.abs(cross) < 5) return null;
  const meters = (dist(currentSamples[idx], b) / PX_PER_METER).toFixed(0);
  return { dir: cross > 0 ? "right" : "left", inMeters: meters };
}

function setWalkInfo(html) {
  walkInfo.innerHTML = html;
}

function startWalking() {
  if (!currentSamples.length) return;
  if (walkState === "arrived") {
    // Restart from beginning
    walkIndex = 0;
    dotEls.forEach((d) => d.classList.remove("passed"));
  }
  walkState = "walking";
  walkBtn.textContent = "⏸ Pause";
  const myToken = ++walkToken;
  const stepMs = 140; // ~1 sample per 140ms = relaxed walking pace

  function tick() {
    if (myToken !== walkToken) return; // canceled / paused
    if (walkIndex >= currentSamples.length) {
      arrive();
      return;
    }
    const p = currentSamples[walkIndex];
    navMarker.setAttribute("cx", p.x);
    navMarker.setAttribute("cy", p.y);
    if (dotEls[walkIndex]) dotEls[walkIndex].classList.add("passed");

    const remM = remainingMeters(walkIndex).toFixed(0);
    const turn = upcomingTurn(walkIndex);
    const dest = currentProduct
      ? `${currentProduct.aisle} · ${AISLES[currentProduct.aisle].name}`
      : "destination";
    let line = `🚶 <b>${remM} m</b> to ${dest}`;
    if (turn) line += ` · ↩ Turn <b>${turn.dir}</b> in ${turn.inMeters} m`;
    setWalkInfo(line);

    walkIndex++;
    setTimeout(tick, stepMs);
  }
  tick();
}

function pauseWalking() {
  walkToken++; // cancels the in-flight tick
  walkState = "paused";
  walkBtn.textContent = "▶ Resume";
  setWalkInfo(
    `⏸ Paused — ${remainingMeters(walkIndex).toFixed(0)} m remaining`,
  );
}

function arrive() {
  walkState = "arrived";
  walkBtn.textContent = "↺ Walk Again";
  const dest = currentProduct
    ? `${currentProduct.name} (${currentProduct.aisle} · ${AISLES[currentProduct.aisle].name})`
    : "destination";
  setWalkInfo(`✅ You've arrived at <b>${dest}</b>`);
}

walkBtn.addEventListener("click", () => {
  if (walkState === "walking") pauseWalking();
  else startWalking();
});

// ---------- Live Walk mode (arrow keys / WASD on a laptop) ----------
// Real phones would feed positions from sensors/beacons. On a laptop we
// let the user "walk" the red marker around manually with the keyboard,
// and the assistant updates distance/turn hints in real time.
const liveBtn = document.getElementById("liveBtn");
const geoBtn = document.getElementById("geoBtn");
let liveMode = false;
let livePos = { x: ENTRANCE.x, y: ENTRANCE.y };
const STEP_PX = 4; // pixels per key press = ~33 cm "step"
const heldKeys = new Set();
let liveLoopHandle = null;

function inBounds(x, y) {
  return x >= 15 && x <= 385 && y >= 15 && y <= 465;
}

// Snap noisy position onto the nearest corridor lane so the user doesn't
// "walk through" shelves — same trick a real IPS would use (map matching).
function snapToCorridor(p) {
  const sx = nearest(V_LANES, p.x);
  const sy = nearest(H_LANES, p.y);
  // Pick whichever lane (vertical or horizontal) we're closer to.
  if (Math.abs(p.x - sx) < Math.abs(p.y - sy)) return { x: sx, y: p.y };
  return { x: p.x, y: sy };
}

function liveUpdateInfo() {
  if (!currentSamples.length || !currentProduct) {
    setWalkInfo(
      `🎮 Live Walk active — use <b>Arrow keys</b> or <b>WASD</b>. Pick an item to navigate.`,
    );
    return;
  }
  // Find the closest point on the planned route.
  let bestI = 0,
    bestD = Infinity;
  for (let i = 0; i < currentSamples.length; i++) {
    const d = dist(livePos, currentSamples[i]);
    if (d < bestD) {
      bestD = d;
      bestI = i;
    }
  }
  // Mark passed dots up to bestI
  dotEls.forEach((d, i) => d.classList.toggle("passed", i <= bestI));

  const offRoute = bestD > 25; // px
  const remM = remainingMeters(bestI).toFixed(0);
  const dest = `${currentProduct.aisle} · ${AISLES[currentProduct.aisle].name}`;
  const turn = upcomingTurn(bestI);
  let line = offRoute
    ? `⚠️ Off route · ${remM} m to ${dest}`
    : `🚶 <b>${remM} m</b> to ${dest}`;
  if (!offRoute && turn) {
    line += ` · ↩ Turn <b>${turn.dir}</b> in ${turn.inMeters} m`;
  }
  // Arrived if very close to the destination
  if (bestI >= currentSamples.length - 2 && bestD < 20) {
    line = `✅ You've arrived at <b>${currentProduct.name}</b>`;
  }
  setWalkInfo(line);
}

function liveTick() {
  let dx = 0,
    dy = 0;
  if (heldKeys.has("ArrowUp") || heldKeys.has("KeyW")) dy -= STEP_PX;
  if (heldKeys.has("ArrowDown") || heldKeys.has("KeyS")) dy += STEP_PX;
  if (heldKeys.has("ArrowLeft") || heldKeys.has("KeyA")) dx -= STEP_PX;
  if (heldKeys.has("ArrowRight") || heldKeys.has("KeyD")) dx += STEP_PX;

  if (dx || dy) {
    const nx = livePos.x + dx;
    const ny = livePos.y + dy;
    if (inBounds(nx, ny)) {
      livePos = { x: nx, y: ny };
      // Light map-matching: snap to nearest corridor when close to one.
      const snapped = snapToCorridor(livePos);
      if (dist(snapped, livePos) < 12) livePos = snapped;
      navMarker.setAttribute("cx", livePos.x);
      navMarker.setAttribute("cy", livePos.y);
      currentLocation = { ...livePos }; // so next route starts from here
      atEntrance = false;
      liveUpdateInfo();
    }
  }
  liveLoopHandle = requestAnimationFrame(liveTick);
}

function enableLiveMode() {
  liveMode = true;
  liveBtn.textContent = "⏹ Stop Live Walk";
  liveBtn.classList.add("active");
  // Cancel any auto-walk simulation so it doesn't fight with the user.
  walkToken++;
  walkState = "idle";
  if (walkBtn.textContent.startsWith("⏸"))
    walkBtn.textContent = "▶ Start Walking";
  livePos = { ...currentLocation };
  navMarker.setAttribute("cx", livePos.x);
  navMarker.setAttribute("cy", livePos.y);
  liveUpdateInfo();
  window.addEventListener("keydown", onLiveKeyDown);
  window.addEventListener("keyup", onLiveKeyUp);
  liveLoopHandle = requestAnimationFrame(liveTick);
}

function disableLiveMode() {
  liveMode = false;
  liveBtn.textContent = "🎮 Live Walk (arrow keys)";
  liveBtn.classList.remove("active");
  heldKeys.clear();
  window.removeEventListener("keydown", onLiveKeyDown);
  window.removeEventListener("keyup", onLiveKeyUp);
  if (liveLoopHandle) cancelAnimationFrame(liveLoopHandle);
  liveLoopHandle = null;
}

function onLiveKeyDown(e) {
  const movementKeys = [
    "ArrowUp",
    "ArrowDown",
    "ArrowLeft",
    "ArrowRight",
    "KeyW",
    "KeyA",
    "KeyS",
    "KeyD",
  ];
  if (movementKeys.includes(e.code)) {
    heldKeys.add(e.code);
    e.preventDefault();
  }
}
function onLiveKeyUp(e) {
  heldKeys.delete(e.code);
}

liveBtn.addEventListener("click", () => {
  if (liveMode) disableLiveMode();
  else enableLiveMode();
});

// ---------- GPS mode (real Geolocation API) ----------
// Disclaimer: indoors this is wildly inaccurate (Wi-Fi/IP based, often
// 30-100m off). Demoed here so you can see the wiring; in a real store
// you'd swap this for BLE beacons or Wi-Fi RTT.
let geoWatchId = null;
let geoOrigin = null; // first GPS reading = map ENTRANCE anchor

function enableGeo() {
  if (!navigator.geolocation) {
    setWalkInfo("⚠️ Geolocation not supported in this browser");
    return;
  }
  geoBtn.textContent = "⏹ Stop GPS";
  geoBtn.classList.add("active");
  setWalkInfo("📡 Acquiring GPS… (laptop indoors = low accuracy)");
  geoWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      const { latitude, longitude, accuracy } = pos.coords;
      if (!geoOrigin) {
        geoOrigin = { lat: latitude, lon: longitude };
        livePos = { x: ENTRANCE.x, y: ENTRANCE.y };
      } else {
        // Convert lat/lon delta to meters, then to map pixels.
        const dLat = latitude - geoOrigin.lat;
        const dLon = longitude - geoOrigin.lon;
        const metersN = dLat * 111320;
        const metersE =
          dLon * 111320 * Math.cos((geoOrigin.lat * Math.PI) / 180);
        livePos = {
          x: ENTRANCE.x + metersE * PX_PER_METER,
          y: ENTRANCE.y - metersN * PX_PER_METER,
        };
      }
      navMarker.setAttribute("cx", livePos.x);
      navMarker.setAttribute("cy", livePos.y);
      currentLocation = { ...livePos };
      atEntrance = false;
      setWalkInfo(
        `📡 GPS · accuracy ±${Math.round(accuracy)} m — move around to test`,
      );
      if (currentSamples.length) liveUpdateInfo();
    },
    (err) => {
      setWalkInfo(`⚠️ GPS error: ${err.message}`);
      disableGeo();
    },
    { enableHighAccuracy: true, maximumAge: 1000, timeout: 10000 },
  );
}

function disableGeo() {
  if (geoWatchId !== null) navigator.geolocation.clearWatch(geoWatchId);
  geoWatchId = null;
  geoOrigin = null;
  geoBtn.textContent = "📡 Use GPS";
  geoBtn.classList.remove("active");
}

geoBtn.addEventListener("click", () => {
  if (geoWatchId !== null) disableGeo();
  else enableGeo();
});

function navigateTo(product) {
  const aisle = AISLES[product.aisle];
  // highlight aisle
  aisleEls.forEach((el) =>
    el.classList.toggle("active", el.dataset.aisle === product.aisle),
  );

  // Route along corridors from the user's current location to the aisle,
  // then draw it and arm the "Start Walking" simulator.
  // If the user paused mid-route earlier, start from where they actually are.
  const liveFrom =
    currentSamples.length && walkIndex > 0 && walkIndex < currentSamples.length
      ? currentSamples[walkIndex]
      : currentLocation;
  const from = liveFrom;
  const to = { x: aisle.x, y: aisle.y };
  const pts = buildRoute(from, to);
  currentSamples = sampleLine(pts, 8);
  currentProduct = product;
  walkIndex = 0;
  walkToken++; // cancel any prior walk
  walkState = "idle";
  walkBtn.disabled = false;
  walkBtn.textContent = "▶ Start Walking";
  drawRoute(currentSamples);
  setWalkInfo(
    `Route ready · <b>${remainingMeters(0).toFixed(0)} m</b> to ${product.aisle} · ${aisle.name}`,
  );

  navHint.textContent = `→ ${product.name}`;

  const startLabel = atEntrance
    ? "Enter the store at the front entrance."
    : `You're currently at <b>aisle ${currentLocation.aisle} · ${currentLocation.aisleName}</b>.`;
  const access = accessPoint(to);
  const turnDir =
    access.x < from.x - 5
      ? "left"
      : access.x > from.x + 5
        ? "right"
        : "straight ahead";
  const rowDesc =
    aisle.y < 150 ? "back row" : aisle.y < 270 ? "middle row" : "front row";
  const sideDesc = access.x < aisle.x ? "left side" : "right side";

  navList.innerHTML = `
    <div class="step"><span class="num">1</span> ${startLabel}</div>
    <div class="step"><span class="num">2</span> Walk into the corridor and head toward the <b>${rowDesc}</b>.</div>
    <div class="step"><span class="num">3</span> Turn <b>${turnDir}</b> and follow the aisle corridor to <b>${product.aisle} · ${aisle.name}</b>.</div>
    <div class="step"><span class="num">4</span> The shelf is on your <b>${sideDesc}</b>. Look for <b>${product.name}</b> by ${product.brand} — $${product.price.toFixed(2)}.</div>
  `;

  // Save the destination as the user's new current location so the
  // next navigation starts from this aisle instead of the entrance.
  currentLocation = {
    x: aisle.x,
    y: aisle.y,
    aisle: product.aisle,
    aisleName: aisle.name,
  };
  atEntrance = false;
}

// Clicking an aisle directly shows what's there
aisleEls.forEach((el) => {
  el.addEventListener("click", () => {
    const code = el.dataset.aisle;
    const items = PRODUCTS.filter((p) => p.aisle === code);
    addMessage(
      `Aisle <b>${code} · ${AISLES[code].name}</b> has ${items.length} items. ` +
        `Want me to list the popular ones?`,
      "ai",
    );
    renderResults({ keywords: [AISLES[code].name] }, [
      { keyword: AISLES[code].name, matches: items.slice(0, 6) },
    ]);
  });
});

// ---------- Photo handlers ----------
function showPreview(file) {
  const url = URL.createObjectURL(file);
  previewImg.src = url;
  previewBox.classList.remove("hidden");
}
closePrev.addEventListener("click", () => {
  previewBox.classList.add("hidden");
  previewImg.src = "";
});

snapInput.addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  showPreview(file);
  addMessage(`📷 Snapped a photo: <em>${escapeHtml(file.name)}</em>`, "user");
  const t = thinking();
  try {
    const result = await AI.recognizeItemFromPhoto(file);
    t.remove();
    const conf = Math.round(result.top.probability * 100);
    const rawLabels = result.predictions
      .map(
        (p) =>
          `${escapeHtml(p.className)} (${Math.round(p.probability * 100)}%)`,
      )
      .join(", ");

    if (result.confident) {
      addMessage(
        `🧠 Vision model: <b>${escapeHtml(result.top.className)}</b> (${conf}% confident).` +
          `<br><small>Raw labels: ${rawLabels}</small>` +
          `<br>Searching for <b>${escapeHtml(result.keyword)}</b>…`,
        "ai",
      );
      await wait(150);
      handleUserText(result.keyword);
    } else {
      // Low confidence — let the user pick from the top grocery candidates.
      const candidates =
        result.ranked.length > 0
          ? result.ranked
          : [{ keyword: result.keyword, score: result.top.probability }];
      const btns = candidates
        .map(
          (c) =>
            `<button class="action-btn" data-pick="${escapeHtml(c.keyword)}">${escapeHtml(c.keyword)}</button>`,
        )
        .join(" ");
      const msg = addMessage(
        `🤔 Not 100% sure. Best guesses:<br><small>${rawLabels}</small>` +
          `<br>Which one is it?<br>${btns}`,
        "ai",
      );
      msg.querySelectorAll("button[data-pick]").forEach((b) => {
        b.addEventListener("click", () => {
          const kw = b.getAttribute("data-pick");
          msg
            .querySelectorAll("button[data-pick]")
            .forEach((x) => (x.disabled = true));
          handleUserText(kw);
        });
      });
    }
  } catch (err) {
    t.remove();
    console.error(err);
    addMessage(
      `⚠️ Couldn't analyze that image (${escapeHtml(err.message || "model error")}). Try another photo.`,
      "ai",
    );
  }
  e.target.value = "";
});

listInput.addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  showPreview(file);
  addMessage(
    `📝 Uploaded list image: <em>${escapeHtml(file.name)}</em>`,
    "user",
  );
  const t = thinking();
  await wait(900);
  const list = AI.recognizeListFromPhoto(file);
  t.remove();
  addMessage(
    `I read your list: <em>${escapeHtml(list)}</em>. Looking everything up…`,
    "ai",
  );
  await wait(300);
  handleUserText(list);
  e.target.value = "";
});

// ---------- Misc ----------
sendBtn.addEventListener("click", () => {
  const v = userInput.value;
  userInput.value = "";
  handleUserText(v);
});
userInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") sendBtn.click();
});
clearBtn.addEventListener("click", () => {
  chat.innerHTML = "";
  resultsEl.innerHTML =
    '<div class="empty">Your AI-curated picks will appear here.</div>';
  resultMeta.textContent = "No query yet";
  navPath.setAttribute("d", "");
  navMarker.setAttribute("cx", -20);
  navMarker.setAttribute("cy", -20);
  // cancel any in-flight GPS-style reveal and remove dots
  animToken++;
  walkToken++;
  if (navDotsGroup) {
    navDotsGroup.remove();
    navDotsGroup = null;
  }
  dotEls = [];
  currentSamples = [];
  currentProduct = null;
  walkIndex = 0;
  walkState = "idle";
  walkBtn.disabled = true;
  walkBtn.textContent = "▶ Start Walking";
  setWalkInfo("No route yet");
  navList.innerHTML = "";
  navHint.textContent = "Pick an item to navigate";
  aisleEls.forEach((el) => el.classList.remove("active"));
  // reset shopper position back to the entrance
  currentLocation = { ...ENTRANCE };
  atEntrance = true;
  addMessage("Cleared. What would you like to find next?", "ai");
});

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function escapeHtml(s) {
  return String(s).replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[c],
  );
}

// ---------- Indoor Positioning: QR anchor + Pedestrian Dead Reckoning ----------
// Real grocery stores use BLE beacons or WiFi RTT (cm-level accuracy) for
// indoor positioning, but those need a native app. Here we combine two
// browser-only techniques to get ~1-2m accuracy on a phone:
//
//   1. QR ANCHORS — a printed QR code at the entrance and each aisle
//      encodes a string like "FM:A1". Scanning one teleports the
//      blue-dot to that aisle's coordinates on the map. This zeroes out
//      drift instantly. Codes are generated by qrcodes.html.
//
//   2. PEDESTRIAN DEAD RECKONING (PDR) — between QR scans the phone's
//      accelerometer detects each footstep (a peak in acceleration
//      magnitude). The compass (DeviceOrientation.alpha) gives heading.
//      Each step advances the blue-dot ~70cm in the heading direction.
//      Drifts ~5%/min, but every aisle QR re-anchors it.
//
// The map is roughly oriented "north = top of screen". When the user
// scans the entrance QR we record the current compass heading as the
// reference for "map up", so subsequent steps are rotated correctly
// regardless of how the store is physically oriented.

const ipsBtn = document.getElementById("ipsBtn");
const qrOverlay = document.getElementById("qrOverlay");
const qrVideo = document.getElementById("qrVideo");
const qrCanvas = document.getElementById("qrCanvas");
const qrHint = document.getElementById("qrHint");
const qrClose = document.getElementById("qrClose");

let ipsActive = false;
let ipsStream = null;
let ipsScanRAF = null;
let ipsHeadingRef = null; // device heading (deg) recorded at last QR scan
let ipsLastStepTime = 0;
let ipsAccelHandler = null;
let ipsOrientHandler = null;
let ipsLastHeading = 0; // current compass heading (deg, 0=north)
const STEP_LENGTH_M = 0.7; // average step length (~70cm)
const STEP_COOLDOWN_MS = 280; // min gap between detected steps
const STEP_ACCEL_THRESHOLD = 11.5; // m/s² magnitude (gravity ≈ 9.8)

function ipsSetHint(text) {
  qrHint.innerHTML = text;
}

async function startIPS() {
  if (ipsActive) return;
  if (typeof jsQR === "undefined") {
    setWalkInfo("⚠️ QR library not loaded. Reload the page.");
    return;
  }

  // Request iOS sensor permission (Safari requires explicit user gesture).
  if (
    typeof DeviceMotionEvent !== "undefined" &&
    typeof DeviceMotionEvent.requestPermission === "function"
  ) {
    try {
      await DeviceMotionEvent.requestPermission();
    } catch (e) {}
  }
  if (
    typeof DeviceOrientationEvent !== "undefined" &&
    typeof DeviceOrientationEvent.requestPermission === "function"
  ) {
    try {
      await DeviceOrientationEvent.requestPermission();
    } catch (e) {}
  }

  // Open camera (back-facing if available)
  try {
    ipsStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" } },
      audio: false,
    });
  } catch (err) {
    setWalkInfo(`⚠️ Camera blocked: ${err.message}`);
    return;
  }
  qrVideo.srcObject = ipsStream;
  await qrVideo.play();

  qrOverlay.classList.remove("hidden");
  ipsSetHint("Scan the <b>Entrance</b> QR code to start");
  ipsActive = true;
  ipsBtn.textContent = "⏹ Stop IPS";
  ipsBtn.classList.add("active");

  // Cancel competing modes
  if (liveMode) disableLiveMode();
  if (geoWatchId !== null) disableGeo();

  scanLoop();
  attachStepSensors();
}

function stopIPS() {
  ipsActive = false;
  if (ipsScanRAF) cancelAnimationFrame(ipsScanRAF);
  ipsScanRAF = null;
  if (ipsStream) {
    ipsStream.getTracks().forEach((t) => t.stop());
    ipsStream = null;
  }
  qrVideo.srcObject = null;
  qrOverlay.classList.add("hidden");
  detachStepSensors();
  ipsBtn.textContent = "📍 Scan QR + Walk";
  ipsBtn.classList.remove("active");
}

function scanLoop() {
  if (!ipsActive) return;
  if (qrVideo.readyState === qrVideo.HAVE_ENOUGH_DATA) {
    const w = qrVideo.videoWidth;
    const h = qrVideo.videoHeight;
    qrCanvas.width = w;
    qrCanvas.height = h;
    const ctx = qrCanvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(qrVideo, 0, 0, w, h);
    const imgData = ctx.getImageData(0, 0, w, h);
    const code = jsQR(imgData.data, w, h, { inversionAttempts: "dontInvert" });
    if (code && code.data && code.data.startsWith("FM:")) {
      handleQRPayload(code.data);
    }
  }
  ipsScanRAF = requestAnimationFrame(scanLoop);
}

// Resolve "FM:A1" or "FM:ENTRANCE" → map coordinates and anchor the blue-dot.
function handleQRPayload(payload) {
  const id = payload.slice(3); // strip "FM:"
  let target;
  if (id === "ENTRANCE") target = { x: ENTRANCE.x, y: ENTRANCE.y, label: "Entrance" };
  else if (AISLES[id])
    target = { x: AISLES[id].x, y: AISLES[id].y, label: `${id} · ${AISLES[id].name}` };
  else return;

  // Anchor the marker.
  livePos = { x: target.x, y: target.y };
  navMarker.setAttribute("cx", livePos.x);
  navMarker.setAttribute("cy", livePos.y);
  currentLocation = { ...livePos };
  atEntrance = id === "ENTRANCE";

  // Record heading reference: assume user is facing "into the store" (map
  // up = away from entrance). Whatever direction the phone currently
  // faces is now the map-up reference.
  ipsHeadingRef = ipsLastHeading;

  ipsSetHint(`✅ Located at <b>${target.label}</b> — close to start walking`);
  setWalkInfo(`📍 Anchored at <b>${target.label}</b> · step tracking active`);
  if (currentSamples.length) liveUpdateInfo();

  // Auto-close after a short success flash
  setTimeout(() => {
    if (ipsActive) {
      qrOverlay.classList.add("hidden");
      // keep the camera/scanner running quietly so step tracking stays alive
      // but actually we don't need the camera between scans → release it
      if (ipsStream) {
        ipsStream.getTracks().forEach((t) => t.stop());
        ipsStream = null;
      }
      qrVideo.srcObject = null;
      if (ipsScanRAF) cancelAnimationFrame(ipsScanRAF);
      ipsScanRAF = null;
    }
  }, 700);
}

// Re-open the camera scanner (button stays "Stop IPS" while step tracking runs).
async function reopenScanner() {
  if (!ipsActive) return;
  try {
    ipsStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" } },
      audio: false,
    });
    qrVideo.srcObject = ipsStream;
    await qrVideo.play();
    qrOverlay.classList.remove("hidden");
    ipsSetHint("Scan an <b>aisle QR</b> to recalibrate");
    scanLoop();
  } catch (err) {
    setWalkInfo(`⚠️ Camera blocked: ${err.message}`);
  }
}

// ----- Step detection (accelerometer) -----
function attachStepSensors() {
  ipsAccelHandler = (e) => {
    const a = e.accelerationIncludingGravity || e.acceleration;
    if (!a) return;
    const mag = Math.hypot(a.x || 0, a.y || 0, a.z || 0);
    const now = performance.now();
    if (
      mag > STEP_ACCEL_THRESHOLD &&
      now - ipsLastStepTime > STEP_COOLDOWN_MS
    ) {
      ipsLastStepTime = now;
      onStep();
    }
  };
  ipsOrientHandler = (e) => {
    // webkitCompassHeading: iOS Safari true-north heading
    const h =
      typeof e.webkitCompassHeading === "number"
        ? e.webkitCompassHeading
        : typeof e.alpha === "number"
          ? 360 - e.alpha
          : null;
    if (h !== null) ipsLastHeading = h;
  };
  window.addEventListener("devicemotion", ipsAccelHandler);
  window.addEventListener("deviceorientation", ipsOrientHandler);
}

function detachStepSensors() {
  if (ipsAccelHandler)
    window.removeEventListener("devicemotion", ipsAccelHandler);
  if (ipsOrientHandler)
    window.removeEventListener("deviceorientation", ipsOrientHandler);
  ipsAccelHandler = null;
  ipsOrientHandler = null;
}

// One footstep detected → advance the blue-dot in the heading direction.
function onStep() {
  if (ipsHeadingRef === null) return; // not anchored yet
  // Direction relative to the map: difference between current heading and
  // the heading we recorded at the last QR scan. 0° = "into the store".
  const relHeading = (ipsLastHeading - ipsHeadingRef + 360) % 360;
  const rad = (relHeading * Math.PI) / 180;

  // On the SVG map: y axis points DOWN, so "forward (into the store)"
  // = decreasing y. dx = sin(rad), dy = -cos(rad).
  const stepPx = STEP_LENGTH_M * PX_PER_METER;
  const dx = Math.sin(rad) * stepPx;
  const dy = -Math.cos(rad) * stepPx;

  let nx = livePos.x + dx;
  let ny = livePos.y + dy;
  if (!inBounds(nx, ny)) return;

  livePos = { x: nx, y: ny };
  // Light map-matching to keep the dot in corridors.
  const snapped = snapToCorridor(livePos);
  if (dist(snapped, livePos) < 14) livePos = snapped;

  navMarker.setAttribute("cx", livePos.x);
  navMarker.setAttribute("cy", livePos.y);
  currentLocation = { ...livePos };
  atEntrance = false;
  if (currentSamples.length) liveUpdateInfo();
  else setWalkInfo(`👣 Step tracking · ${ipsLastHeading.toFixed(0)}° heading`);
}

// Buttons
ipsBtn.addEventListener("click", () => {
  if (ipsActive) {
    // If overlay closed but tracking running, reopen scanner instead of stopping.
    if (qrOverlay.classList.contains("hidden")) reopenScanner();
    else stopIPS();
  } else {
    startIPS();
  }
});
qrClose.addEventListener("click", () => stopIPS());

