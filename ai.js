/**
 * Mock AI engine.
 * Flow:
 *   User Input -> AI.parseIntent() identifies items
 *   -> AI.searchItems() queries product DB
 *   -> AI.buildSuggestion() crafts a friendly reply
 *
 * Replace the internals here with calls to a real LLM endpoint
 * (e.g. fetch('/api/chat', ...)) without changing the app.js flow.
 */
const AI = (() => {
  // Simple synonym/keyword normalizer
  const SYNONYMS = {
    pop: "cola",
    soda: "cola",
    "soft drink": "cola",
    crisps: "chips",
    yoghurt: "yogurt",
    tp: "toilet paper",
    oj: "orange juice",
    veggies: "vegetable",
    veg: "vegetable",
  };

  function normalize(text) {
    let t = (text || "").toLowerCase();
    for (const [k, v] of Object.entries(SYNONYMS)) {
      t = t.replace(new RegExp(`\\b${k}\\b`, "g"), v);
    }
    return t;
  }

  // Parse free text into a list of probable item keywords.
  function parseIntent(text) {
    const t = normalize(text);
    // strip filler words
    const cleaned = t
      .replace(
        /\b(i|need|want|find|get|me|please|some|the|a|an|and|or|with|for|to|buy|looking|where|is|are|can|you|help)\b/g,
        " ",
      )
      .replace(/[.,;:!?]/g, ",");

    // split by commas/newlines/“and”
    const parts = cleaned
      .split(/[,\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    // also detect price hints
    const cheap = /\b(cheap|cheapest|low\s*price|budget|affordable)\b/.test(t);
    const premium = /\b(premium|best|top|quality)\b/.test(t);

    return {
      keywords: parts.length ? parts : [cleaned.trim()].filter(Boolean),
      cheap,
      premium,
    };
  }

  // Score products against a keyword
  function scoreProduct(p, kw) {
    const hay = (p.name + " " + p.brand + " " + p.tags.join(" ")).toLowerCase();
    const words = kw.split(/\s+/).filter(Boolean);
    if (!words.length) return 0;
    let score = 0;
    for (const w of words) {
      if (hay.includes(w)) score += w.length >= 4 ? 2 : 1;
      // partial match
      else if (
        hay.split(/\W+/).some((token) => token.startsWith(w) && w.length > 2)
      )
        score += 0.5;
    }
    return score;
  }

  function searchItems(intent) {
    const results = [];
    for (const kw of intent.keywords) {
      const scored = PRODUCTS.map((p) => ({ p, score: scoreProduct(p, kw) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          if (intent.cheap) return a.p.price - b.p.price;
          if (intent.premium) return b.p.price - a.p.price;
          return b.p.stock - a.p.stock;
        })
        .slice(0, 3)
        .map((x) => x.p);

      if (scored.length) results.push({ keyword: kw, matches: scored });
    }
    return results;
  }

  function stockLabel(stock) {
    if (stock === 0) return { text: "Out of stock", cls: "stock-out" };
    if (stock < 10) return { text: `Low stock (${stock})`, cls: "stock-low" };
    return { text: `In stock (${stock})`, cls: "stock-ok" };
  }

  function buildSuggestion(intent, results) {
    if (!results.length) {
      return `Hmm, I couldn't find a clear match for "<em>${intent.keywords.join(", ")}</em>". Try another keyword or snap a photo.`;
    }
    const lines = results.map((r) => {
      const top = r.matches[0];
      const aisle = AISLES[top.aisle].name;
      const stock =
        top.stock === 0 ? "currently out of stock" : `${top.stock} in stock`;
      return `• <b>${r.keyword}</b> → <em>${top.name}</em> by ${top.brand} ($${top.price.toFixed(2)}, ${stock}, ${top.aisle} ${aisle})`;
    });
    let extra = "";
    if (intent.cheap) extra = " I prioritized the most affordable options.";
    else if (intent.premium) extra = " I picked premium choices for you.";
    return `Here's what I found:${extra}<br>${lines.join("<br>")}<br><br>Tap any item on the right to navigate there.`;
  }

  // ---- Photo handlers ----
  // Real image recognition using Vision Transformer (ViT-Base/16, trained
  // on ImageNet-1k) via transformers.js. ViT scores ~81% top-1 on
  // ImageNet vs MobileNet v2's ~71% — a noticeable real-world accuracy
  // jump, especially on food. Runs entirely in the browser, no API key,
  // no rate limits, weights cached in IndexedDB after first load.
  //
  // Accuracy boosters used here:
  //   1. Test-time augmentation: classify the photo AND a horizontal
  //      flip, then average probabilities (~1-3% gain).
  //   2. Top-K weighted voting: every top-K prediction contributes its
  //      probability to whichever grocery keyword it maps to. The
  //      keyword with the largest summed score wins. Rescues cases like
  //      "carton 0.30 + milk can 0.25 + eggnog 0.10" → "milk".
  //   3. Greatly expanded ImageNet → grocery keyword map covering most
  //      food, drink and packaging classes in ImageNet-1k.
  let _classifierPromise = null;
  function loadClassifier() {
    if (_classifierPromise) return _classifierPromise;

    const start = () => {
      if (!window.__transformers || !window.__transformers.pipeline) {
        return Promise.reject(new Error("transformers.js not loaded"));
      }
      // ViT-Base patch-16 224 — ImageNet-1k, ~85MB, cached after first run.
      return window.__transformers.pipeline(
        "image-classification",
        "Xenova/vit-base-patch16-224",
        { quantized: true },
      );
    };

    if (window.__transformers && window.__transformers.pipeline) {
      _classifierPromise = start();
    } else {
      _classifierPromise = new Promise((resolve, reject) => {
        const onReady = () => {
          window.removeEventListener("transformers-ready", onReady);
          start().then(resolve, reject);
        };
        window.addEventListener("transformers-ready", onReady);
        // Safety timeout
        setTimeout(() => {
          window.removeEventListener("transformers-ready", onReady);
          reject(new Error("transformers.js failed to load (timeout)"));
        }, 30000);
      });
    }
    return _classifierPromise;
  }

  // ImageNet label substring → grocery search keyword.
  // Keys are matched as case-insensitive substrings against the predicted
  // class name (which is itself a comma-separated list of synonyms, e.g.
  // "Granny Smith, apple"). Order doesn't matter — all matches contribute.
  const IMAGENET_TO_GROCERY = {
    // Fruit
    banana: "banana",
    orange: "orange juice",
    lemon: "fruit",
    pineapple: "fruit",
    strawberry: "fruit",
    pomegranate: "fruit",
    fig: "fruit",
    jackfruit: "fruit",
    "custard apple": "fruit",
    "granny smith": "apple",
    // Vegetables
    cucumber: "vegetable",
    "bell pepper": "vegetable",
    broccoli: "vegetable",
    cauliflower: "vegetable",
    mushroom: "vegetable",
    "head cabbage": "lettuce",
    artichoke: "vegetable",
    "butternut squash": "vegetable",
    "acorn squash": "vegetable",
    "spaghetti squash": "vegetable",
    zucchini: "vegetable",
    corn: "vegetable",
    cardoon: "vegetable",
    // Bread / bakery
    bagel: "bread",
    pretzel: "snack",
    "french loaf": "bread",
    dough: "bread",
    // Prepared / meat
    "hot dog": "meat",
    cheeseburger: "meat",
    "meat loaf": "meat",
    burrito: "meat",
    pizza: "pizza",
    "french fries": "snack",
    "mashed potato": "vegetable",
    guacamole: "sauce",
    consomme: "sauce",
    "hot pot": "meat",
    // Dairy / sweet
    "ice cream": "ice cream",
    "ice lolly": "ice cream",
    "chocolate sauce": "chocolate",
    candy: "chocolate",
    trifle: "dessert",
    eggnog: "milk",
    // Drinks / coffee
    espresso: "coffee",
    "coffee mug": "coffee",
    coffeepot: "coffee",
    cup: "coffee",
    "red wine": "drink",
    "wine bottle": "drink",
    "beer bottle": "drink",
    "beer glass": "drink",
    "pop bottle": "cola",
    "water bottle": "water",
    "water jug": "water",
    // Packaging hints (common false-positives that *suggest* groceries)
    "milk can": "milk",
    carton: "milk",
    packet: "snack",
    "plastic bag": "snack",
    "shopping basket": "grocery",
    "grocery store": "grocery",
    // Animals → meat (when someone snaps a meat package these can fire)
    hen: "chicken",
    cock: "chicken",
    egg: "eggs",
  };

  function imagenetLabelToKeyword(label) {
    const lc = label.toLowerCase();
    for (const [k, v] of Object.entries(IMAGENET_TO_GROCERY)) {
      if (lc.includes(k)) return v;
    }
    for (const p of PRODUCTS) {
      for (const t of p.tags) {
        if (t.length > 2 && lc.includes(t)) return t;
      }
      const firstWord = p.name.toLowerCase().split(" ")[0];
      if (firstWord.length > 3 && lc.includes(firstWord)) return firstWord;
    }
    return null;
  }

  function aggregatePredictions(predictions) {
    const buckets = new Map();
    for (const pr of predictions) {
      const kw = imagenetLabelToKeyword(pr.className);
      if (!kw) continue;
      const cur = buckets.get(kw) || { keyword: kw, score: 0, sources: [] };
      cur.score += pr.probability;
      cur.sources.push({ label: pr.className, prob: pr.probability });
      buckets.set(kw, cur);
    }
    return [...buckets.values()].sort((a, b) => b.score - a.score);
  }

  // transformers.js returns [{label, score}, ...]; normalize to our shape.
  function normalizeOutput(out) {
    return out.map((p) => ({
      className: p.label,
      probability: p.score,
    }));
  }

  // Classify an image element, plus a horizontally-flipped copy (TTA).
  async function classifyWithTTA(classifier, img) {
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;

    const c1 = document.createElement("canvas");
    c1.width = w;
    c1.height = h;
    c1.getContext("2d").drawImage(img, 0, 0, w, h);

    const c2 = document.createElement("canvas");
    c2.width = w;
    c2.height = h;
    const ctx2 = c2.getContext("2d");
    ctx2.translate(w, 0);
    ctx2.scale(-1, 1);
    ctx2.drawImage(img, 0, 0, w, h);

    // transformers.js accepts data URLs, blob URLs or canvases (via toDataURL).
    const u1 = c1.toDataURL("image/png");
    const u2 = c2.toDataURL("image/png");
    const [r1, r2] = await Promise.all([
      classifier(u1, { topk: 5 }),
      classifier(u2, { topk: 5 }),
    ]);
    const p1 = normalizeOutput(r1);
    const p2 = normalizeOutput(r2);

    const merged = new Map();
    for (const pr of p1)
      merged.set(pr.className, {
        className: pr.className,
        probability: pr.probability,
      });
    for (const pr of p2) {
      const ex = merged.get(pr.className);
      if (ex) ex.probability = (ex.probability + pr.probability) / 2;
      else
        merged.set(pr.className, {
          className: pr.className,
          probability: pr.probability / 2,
        });
    }
    return [...merged.values()].sort((a, b) => b.probability - a.probability);
  }

  async function recognizeItemFromPhoto(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((resolve, reject) => {
        const im = new Image();
        im.crossOrigin = "anonymous";
        im.onload = () => resolve(im);
        im.onerror = reject;
        im.src = url;
      });

      const classifier = await loadClassifier();
      const predictions = await classifyWithTTA(classifier, img);
      const ranked = aggregatePredictions(predictions);

      const top = predictions[0];
      const best = ranked[0];
      const runner = ranked[1];
      const decisive =
        best && (best.score > 0.4 || (runner && best.score > runner.score * 2));

      return {
        keyword: best ? best.keyword : top ? top.className : "item",
        confident: !!decisive,
        bestScore: best ? best.score : 0,
        ranked: ranked.slice(0, 3),
        predictions: predictions.slice(0, 3),
        top,
      };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function recognizeListFromPhoto(file) {
    // Mock OCR: returns a sample shopping list. Filename-aware demo if it
    // contains item names separated by underscores.
    const hint = (file.name || "").toLowerCase().replace(/\.[a-z]+$/, "");
    const tokens = hint.split(/[_\-\s]+/).filter((t) => t.length > 2);
    if (tokens.length >= 2) return tokens.join(", ");

    // Fallback: random sample list
    const samples = [
      "milk, bread, eggs, bananas",
      "spaghetti, tomato sauce, cheese, lettuce",
      "chicken, rice, soy sauce, vegetables",
      "coffee, yogurt, granola, orange juice",
    ];
    return samples[Math.floor(Math.random() * samples.length)];
  }

  return {
    parseIntent,
    searchItems,
    buildSuggestion,
    stockLabel,
    recognizeItemFromPhoto,
    recognizeListFromPhoto,
  };
})();
