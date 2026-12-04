// ============================================================
// CONFABULATOR — app
// Plain JavaScript modules, no build step. Firebase is loaded from
// Google's CDN. Sections:
//   1. Setup and state      5. Rendering
//   2. Matching             6. Forms and dialogs
//   3. Firebase wiring      7. Admin panel
//   4. Data actions         8. Demo data
// ============================================================

import { firebaseConfig, cloudinary, site, starterCategories, projectHub } from "./config.js";

// ---------- 1. Setup and state ----------
const FIREBASE_VERSION = "10.12.2";
const DEMO = !firebaseConfig.apiKey || firebaseConfig.apiKey.startsWith("PASTE");

const S = {
  user: null,          // Firebase user, or null
  isAdmin: false,
  isMember: false,
  entries: [],         // [{id, title, categoryId, place, story, links, imageUrl, year, groupId, authorId, authorName, createdAt}]
  categories: [],      // [{id, name}]
  pending: [],         // admin only: suggested categories
  members: [],         // admin only: [{id: email, note}]
  people: [],          // admin only: everyone who has signed in [{id: uid, name, email, status}]
  openEnrollment: false, // anyone with a Google account may post
  myStatus: "ok",      // this viewer's status: ok | hidden | blocked
  log: [],             // admin only: the matching report (matchLog collection)
  cat: "all",
  q: "",
  person: null,        // uid to filter by
  sort: "newest",      // newest (first posted) | active (latest post or +1) | most | az
  editingId: null,
};

let fb = null;         // Firebase functions once loaded
let db = null;
let auth = null;

// "New" stamps: anything posted since this browser's previous visit.
// The previous-visit time is kept for the whole tab, so reloading doesn't clear the stamps.
let prevVisit = 0;
try {
  const held = sessionStorage.getItem("confab.prevVisit");
  if (held !== null) prevVisit = Number(held) || 0;
  else {
    prevVisit = Number(localStorage.getItem("confab.lastVisit")) || 0;
    sessionStorage.setItem("confab.prevVisit", String(prevVisit));
  }
  localStorage.setItem("confab.lastVisit", String(Date.now()));
} catch { /* private window: no stamps, nothing else changes */ }

const $ = (sel) => document.querySelector(sel);

// Tiny element builder. Text always goes in as text, never as HTML.
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v == null) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const isHttp = (u) => typeof u === "string" && /^https?:\/\//i.test(u.trim());
const slug = (s) => s.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
// Name for a category id. Falls back to the starter list, so entries still read
// "Music" before the admin has added the starter categories to the database.
const catName = (id) =>
  S.categories.find((c) => c.id === id)?.name ||
  starterCategories.find((n) => slug(n) === id) ||
  "Other";
const toDate = (t) => (t?.toDate ? t.toDate() : t instanceof Date ? t : t ? new Date(t) : null);
const ms = (t) => toDate(t)?.getTime() || Date.now();
const fmtDate = (t) => { const d = toDate(t); return d ? d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "just now"; };
// Names with normal capitals: "dewi win" → "Dewi Win", "JULIA" → "Julia".
// A word that already mixes capitals ("McKenna", "DeShawn") is left as typed.
function nameCase(name) {
  return String(name || "").trim().replace(/\s+/g, " ").split(" ").map((word) =>
    word === word.toLowerCase() || word === word.toUpperCase()
      ? word.toLowerCase().replace(/(^|[-'’])(\p{L})/gu, (m, sep, ch) => sep + ch.toUpperCase())
      : word).join(" ");
}
const myName = () => nameCase(S.user?.displayName || S.user?.email?.split("@")[0] || "Someone").slice(0, 60);

function toast(msg) {
  document.querySelectorAll(".toast").forEach((t) => t.remove());
  const t = h("div", { class: "toast", role: "status" }, msg);
  document.body.append(t);
  setTimeout(() => t.remove(), 3200);
}

// Project hub: loads the Suggestion button, and reports key actions to the hub's activity feed.
const HUB = (projectHub?.url || "").replace(/\/+$/, "");
if (HUB) {
  const tag = document.createElement("script");
  tag.type = "module";
  tag.src = HUB + "/suggest.js";
  tag.dataset.hubSite = projectHub.site;
  tag.dataset.hubName = site.name;
  document.body.append(tag);
}
const report = (type, summary, url) => { if (!DEMO) window.hub?.activity?.(type, summary, { actor: myName(), url }); };
const entryUrl = (id) => `${location.origin}${location.pathname}#e=${id}`;

// Cloudinary: ask for a resized, auto-format copy so pages stay light.
function sized(url, w) {
  if (!isHttp(url)) return "";
  return url.includes("res.cloudinary.com") && url.includes("/upload/")
    ? url.replace("/upload/", `/upload/c_fill,w_${w},h_${Math.round(w * 9 / 16)},q_auto,f_auto/`)
    : url;
}

// YouTube links get a thumbnail when no photo was added.
function youTubeThumb(link) {
  const m = String(link || "").match(/(?:youtu\.be\/|v=|shorts\/)([\w-]{11})/);
  return m ? `https://img.youtube.com/vi/${m[1]}/hqdefault.jpg` : "";
}

// All of an entry's links. Older entries have a single `link`; newer ones a `links` list.
const MAX_LINKS = 6;
function entryLinks(e) {
  const list = Array.isArray(e?.links) && e.links.length ? e.links : (e?.link ? [e.link] : []);
  return list.filter(isHttp);
}

// The story text with links made clickable: [words](https://…) shows just the words
// as a link; a bare web address shows as itself.
const WORD_LINK = /^\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)$/;
function linkify(text) {
  const parts = String(text).split(/(\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<>"]+)/g);
  return parts.map((part, i) => {
    if (i % 2 === 0) return part;
    const named = part.match(WORD_LINK);
    if (named) return h("a", { href: named[2], target: "_blank", rel: "noopener" }, named[1]);
    const trail = part.match(/[.,;:!?)\]]+$/)?.[0] || "";
    const url = trail ? part.slice(0, -trail.length) : part;
    return [h("a", { href: url, target: "_blank", rel: "noopener" }, url), trail];
  });
}

// The story with simple formatting: **bold**, *italic*, and clickable web addresses.
// Built as page elements, never as HTML, so nothing typed can inject code.
function richText(text) {
  const parts = String(text).split(/(\*\*[^*\n]+?\*\*|\*[^*\s][^*\n]*?\*)/g);
  return parts.map((part, i) => {
    if (i % 2 === 0) return linkify(part);
    if (part.startsWith("**")) return h("strong", {}, linkify(part.slice(2, -2)));
    return h("em", {}, linkify(part.slice(1, -1)));
  });
}

// "Miles Davis · 1959": who or where, plus the release year when there is one.
const metaLine = (e) => [e.place, e.year].filter(Boolean).join(" · ");

// The story as plain text, for card previews and search.
const plainText = (text) => String(text || "").replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1").replace(/\*\*([^*\n]+?)\*\*/g, "$1").replace(/\*([^*\s][^*\n]*?)\*/g, "$1");

// Wraps the selected words in the story box with ** or *.
function wrapSelection(marker) {
  const t = $("#fStory");
  const { selectionStart: a, selectionEnd: b, value: v } = t;
  const picked = v.slice(a, b);
  // Already wrapped? Unwrap it.
  if (v.slice(a - marker.length, a) === marker && v.slice(b, b + marker.length) === marker) {
    t.value = v.slice(0, a - marker.length) + picked + v.slice(b + marker.length);
    t.setSelectionRange(a - marker.length, b - marker.length);
  } else {
    t.value = v.slice(0, a) + marker + picked + marker + v.slice(b);
    t.setSelectionRange(a + marker.length, b + marker.length);
  }
  t.focus();
}

function linkLabel(link) {
  try {
    const host = new URL(link).hostname.replace(/^www\./, "");
    if (/youtube|youtu\.be/.test(host)) return "Watch on YouTube";
    if (/spotify/.test(host)) return "Listen on Spotify";
    if (/google\.[a-z.]+$/.test(host) || /maps\.app\.goo\.gl/.test(host)) return "Open map";
    if (/wikipedia\.org$/.test(host)) return "Read on Wikipedia";
    if (/music\.apple\.com$/.test(host)) return "Listen on Apple Music";
    if (/bandcamp\.com$/.test(host)) return "Listen on Bandcamp";
    if (/imdb\.com$/.test(host)) return "See on IMDb";
    return "Visit " + host;
  } catch { return "Open link"; }
}

// ---------- 2. Matching ----------
// When two friends recommend the same thing, their entries share a group.
// An entry's group key is its groupId, or its own id if it has none, so the
// first entry about a thing never has to be changed when others join it.
// Matching runs in the browser when someone posts; nobody is asked anything.
// Every automatic grouping is written to the admin's matching report, where
// it can be confirmed or split back out.

const AUTO_MATCH = 0.8;   // at or above: grouped automatically
const MAYBE_MATCH = 0.6;  // between this and AUTO_MATCH: listed for the admin to decide
const SHORT_NOTE = 280;   // a story this short (or blank) in a group shows as a +1

const groupKey = (e) => e.groupId || e.id;

// "The Efrain's on Main!" → "efrains on main". Accents, punctuation and leading articles are ignored.
const ARTICLES = new Set(["the", "a", "an", "le", "la", "les", "el", "los", "las"]);
function normTitle(s) {
  return String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/&/g, " and ").replace(/['’`]/g, "").replace(/[^a-z0-9]+/g, " ").trim()
    .split(" ").filter((w, i) => w && !(i === 0 && ARTICLES.has(w))).join(" ");
}

// Similarity of two strings from 0 to 1, by shared letter pairs (Dice coefficient).
function similarity(a, b) {
  a = a.replace(/ /g, ""); b = b.replace(/ /g, "");
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const pairs = new Map();
  for (let i = 0; i < a.length - 1; i++) { const p = a.slice(i, i + 2); pairs.set(p, (pairs.get(p) || 0) + 1); }
  let shared = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const p = b.slice(i, i + 2), n = pairs.get(p);
    if (n) { shared++; pairs.set(p, n - 1); }
  }
  return (2 * shared) / (a.length - 1 + b.length - 1);
}

// A link reduced to what identifies the thing: no https, www, tracking codes or trailing slash.
// Links to big general sites' front pages identify nothing, so they're ignored.
const GENERIC_HOSTS = /^(google\.[a-z.]+|maps\.google\.[a-z.]+|youtube\.com|spotify\.com|open\.spotify\.com|[a-z]+\.wikipedia\.org|imdb\.com|amazon\.[a-z.]+|apple\.com|music\.apple\.com|yelp\.com|tripadvisor\.com|facebook\.com|instagram\.com|goo\.gl|maps\.app\.goo\.gl|bandcamp\.com|nytimes\.com)$/;
function linkKey(url) {
  try {
    const u = new URL(String(url).trim());
    const host = u.hostname.toLowerCase().replace(/^(www|m)\./, "");
    const yt = host === "youtu.be" ? u.pathname.slice(1, 12) : /youtube\.com$/.test(host) ? (u.searchParams.get("v") || "") : "";
    if (yt) return "youtube:" + yt;
    const path = decodeURIComponent(u.pathname).replace(/\/+$/, "").toLowerCase();
    if (!path && GENERIC_HOSTS.test(host)) return "";
    return host + path;
  } catch { return ""; }
}

// Do two "where, or by whom" lines plausibly describe the same place or maker?
function placesAgree(a, b) {
  const A = normTitle(a), B = normTitle(b);
  if (!A || !B) return true;
  const words = new Set(A.split(" "));
  return B.split(" ").some((w) => words.has(w));
}

// How sure are we that entries x and y are about the same thing? → {score, reason}
function compare(x, y) {
  const lx = new Set(entryLinks(x).map(linkKey).filter(Boolean));
  if (entryLinks(y).some((l) => lx.has(linkKey(l)))) return { score: 1, reason: "same link" };

  const a = normTitle(x.title), b = normTitle(y.title);
  if (!a || !b) return { score: 0, reason: "" };
  let score = 0, reason = "";
  if (a === b) { score = 1; reason = "same name"; }
  else {
    const [short, long] = a.length < b.length ? [a, b] : [b, a];
    if (short.length >= 5 && (" " + long + " ").includes(" " + short + " ")) { score = 0.85; reason = "one name contains the other"; }
    const sim = similarity(a, b);
    if (sim > score) { score = sim; reason = "similar name"; }
  }
  // Same name but likely a different thing: lower it to "ask the admin".
  const sameCat = x.categoryId === y.categoryId;
  const yearsDiffer = x.year && y.year && x.year !== y.year;
  if (!sameCat) { score = Math.min(score, 0.7); reason += ", different category"; }
  if (yearsDiffer) { score = Math.min(score, 0.65); reason += ", different year"; }
  if (!placesAgree(x.place, y.place)) { score = Math.min(score, 0.65); reason += ", different place or maker"; }
  return { score: Math.round(score * 100) / 100, reason };
}

// The best existing group for a new or edited entry, or null.
function findMatch(data, excludeId = null) {
  let best = null;
  for (const e of S.entries) {
    if (e.id === excludeId || (excludeId && groupKey(e) === excludeId)) continue;
    const m = compare(data, e);
    if (m.score < AUTO_MATCH) continue;
    const size = groupMembers(groupKey(e)).length;
    if (!best || m.score > best.score || (m.score === best.score && size > best.size)) {
      best = { ...m, entry: e, key: groupKey(e), size };
    }
  }
  return best;
}

const groupMembers = (key) => S.entries.filter((e) => groupKey(e) === key);

// All entries bundled into groups, each with a lead entry (the fullest one) for the card.
function buildGroups(entries = S.entries) {
  const map = new Map();
  for (const e of entries) {
    const k = groupKey(e);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(e);
  }
  return [...map.entries()].map(([key, list]) => {
    list.sort((a, b) => ms(a.createdAt) - ms(b.createdAt));
    // The first person to post it leads: their words go on the card and at the top of the group.
    const lead = list[0];
    const people = [...new Map(list.map((e) => [e.authorId, e.authorName])).values()];
    // Name, category, place and year come from the first post; the story shown on the card from the fullest.
    const first = list[0];
    const head = { title: first.title, categoryId: first.categoryId,
                   place: first.place || lead.place, year: first.year || lead.year };
    return { key, list, lead, head, people, latest: Math.max(...list.map((e) => ms(e.createdAt))) };
  });
}

// A group's entries split into full write-ups ("takes") and short +1s.
function takesAndNods(g) {
  const takes = [], nods = [];
  for (const e of g.list) {
    (e === g.lead || plainText(e.story).length > SHORT_NOTE ? takes : nods).push(e);
  }
  takes.sort((a, b) => (a === g.lead ? -1 : b === g.lead ? 1 : ms(a.createdAt) - ms(b.createdAt)));
  return { takes, nods };
}

// Every link from the group, with duplicates removed.
function groupLinks(g) {
  const seen = new Set(), out = [];
  for (const e of [g.lead, ...g.list]) for (const l of entryLinks(e)) {
    const k = linkKey(l) || l;
    if (!seen.has(k)) { seen.add(k); out.push(l); }
  }
  return out;
}

const names = (list) => list.length <= 2 ? list.join(" and ") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`;

// Categories in A to Z order, except "Other", which always comes last.
const isOther = (c) => c.id === "other" || /^other$/i.test(String(c.name).trim());
const byCategory = (a, b) => isOther(a) - isOther(b) || a.name.localeCompare(b.name);

// ---------- 3. Firebase wiring ----------
async function startFirebase() {
  const base = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}`;
  const [app, authMod, fs] = await Promise.all([
    import(`${base}/firebase-app.js`),
    import(`${base}/firebase-auth.js`),
    import(`${base}/firebase-firestore.js`),
  ]);
  fb = { ...authMod, ...fs };
  const firebaseApp = app.initializeApp(firebaseConfig);
  auth = authMod.getAuth(firebaseApp);
  db = fs.getFirestore(firebaseApp);

  // Public data: everyone sees active categories and entries.
  fb.onSnapshot(
    fb.query(fb.collection(db, "categories"), fb.where("status", "==", "active")),
    (snap) => {
      S.categories = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort(byCategory);
      render();
    },
    (err) => showBanner("Error", "Couldn't load categories: " + err.message)
  );
  // Entries come from up to three lists, merged: visible posts (everyone),
  // your own posts (including hidden ones), and every post (admin only).
  const listen = (key, q) => fb.onSnapshot(q,
    (snap) => {
      SRC[key] = new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data({ serverTimestamps: "estimate" }) }]));
      mergeEntries();
    },
    (err) => { if (key === "pub") showBanner("Error", "Couldn't load favorites: " + err.message); else console.warn(key, err.message); });
  listen("pub", fb.query(fb.collection(db, "entries"), fb.where("hidden", "==", false), fb.limit(1000)));
  fb.onSnapshot(fb.doc(db, "settings", "site"),
    (snap) => { S.openEnrollment = !!snap.data()?.openEnrollment; recomputeMember(); render(); if ($("#admin").open) renderAdmin(); },
    () => {});

  let adminUnsubs = [];
  authMod.onAuthStateChanged(auth, async (user) => {
    adminUnsubs.forEach((u) => u());
    adminUnsubs = [];
    delete SRC.own; delete SRC.all;
    S.myStatus = "ok"; S.people = []; S.onList = false;
    S.user = user;
    S.isAdmin = false;
    S.isMember = false;
    S.pending = [];
    S.members = [];
    S.log = [];
    if (user) {
      try {
        S.isAdmin = (await fb.getDoc(fb.doc(db, "admins", user.uid))).exists();
        S.onList = (await fb.getDoc(fb.doc(db, "members", (user.email || "").toLowerCase()))).exists();
      } catch (e) { console.warn(e); }
      // Your own record: created the first time you sign in; your status decides what you may do.
      try {
        const ref = fb.doc(db, "people", user.uid);
        const me = await fb.getDoc(ref);
        if (me.exists()) {
          S.myStatus = me.data().status || "ok";
          fb.updateDoc(ref, { name: myName(), lastSeen: fb.serverTimestamp() }).catch(() => {});
        } else {
          await fb.setDoc(ref, { name: myName(), email: (user.email || "").toLowerCase().slice(0, 120), status: "ok",
                                 joinedAt: fb.serverTimestamp(), lastSeen: fb.serverTimestamp() });
        }
      } catch (e) { console.warn("people", e.message); }
      recomputeMember();
      adminUnsubs.push(listen("own", fb.query(fb.collection(db, "entries"), fb.where("authorId", "==", user.uid))));
      // Keep the public display name current.
      fb.setDoc(fb.doc(db, "profiles", user.uid), {
        displayName: myName(),
        photoURL: (user.photoURL || "").slice(0, 500),
        updatedAt: fb.serverTimestamp(),
      }).catch((e) => console.warn("profile", e));

      if (S.isAdmin) {
        const refresh = () => { renderAccount(); if ($("#admin").open) renderAdmin(); };
        adminUnsubs.push(fb.onSnapshot(
          fb.query(fb.collection(db, "categories"), fb.where("status", "==", "pending")),
          (snap) => { S.pending = snap.docs.map((d) => ({ id: d.id, ...d.data() })); refresh(); }
        ));
        adminUnsubs.push(fb.onSnapshot(fb.collection(db, "members"),
          (snap) => { S.members = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => a.id.localeCompare(b.id)); refresh(); }
        ));
        adminUnsubs.push(listen("all", fb.query(fb.collection(db, "entries"), fb.limit(2000))));
        adminUnsubs.push(fb.onSnapshot(fb.collection(db, "people"),
          (snap) => { S.people = snap.docs.map((d) => { const p = d.data({ serverTimestamps: "estimate" }); return { id: d.id, ...p, name: nameCase(p.name) }; }); refresh(); },
          (err) => console.warn("people", err.message)));
        adminUnsubs.push(fb.onSnapshot(
          fb.query(fb.collection(db, "matchLog"), fb.orderBy("createdAt", "desc"), fb.limit(300)),
          (snap) => { S.log = snap.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: "estimate" }) })); refresh(); },
          (err) => console.warn("matchLog", err.message)
        ));
      }
    }
    mergeEntries();
    if (S.isAdmin && location.hash === "#admin" && !$("#admin").open) openAdmin();
    if (user && afterSignIn) {
      const then = afterSignIn; afterSignIn = null;
      if (!S.isMember) toast(S.myStatus === "blocked" ? "Posting is turned off for this account." : `You're signed in. Ask ${site.ownerName} to add ${user.email} so you can post.`);
      else if (then === "add") openEditor();
      else openDetail(then);
    }
  });
}

// Entry lists by source; S.entries is their union.
const SRC = {};
let backfilled = false;
function mergeEntries() {
  const all = new Map();
  for (const key of ["pub", "own", "all"]) for (const [id, e] of SRC[key] || []) all.set(id, { ...e, authorName: nameCase(e.authorName) });
  S.entries = [...all.values()].sort((a, b) => ms(b.createdAt) - ms(a.createdAt));
  render();
  refreshOpenDialogs();
  openFromHash();
  // Posts made before hiding existed have no "hidden" field, so the public list can't see them.
  // The admin's browser marks them visible once.
  if (S.isAdmin && SRC.all && !backfilled) {
    backfilled = true;
    const old = [...SRC.all.values()].filter((e) => !("hidden" in e));
    if (old.length) {
      toast(`Making ${old.length} older posts visible to everyone…`);
      Promise.all(old.map((e) => updateEntry(e.id, { hidden: false }).catch((err) => console.warn(e.id, err.message))));
    }
  }
}

function recomputeMember() {
  S.isMember = S.isAdmin || (!!S.user && S.myStatus !== "blocked" && (S.onList || S.openEnrollment));
}

// What to do once sign-in finishes: "add" opens the form, a group key opens that card for a +1.
let afterSignIn = null;
async function signIn(then = null) {
  if (DEMO) { toast("Demo mode: you're already signed in as a sample admin."); return; }
  afterSignIn = then;
  try {
    await fb.signInWithPopup(auth, new fb.GoogleAuthProvider());
  } catch (e) {
    if (e.code !== "auth/popup-closed-by-user") showBanner("Sign-in", e.message);
  }
}

// ---------- 4. Data actions ----------
// Every write goes through these few functions. In demo mode they change the
// in-memory lists instead, so the whole site can be tried without Firebase.
const now = () => (DEMO ? new Date() : fb.serverTimestamp());

async function addEntry(data) {
  const full = { ...data, hidden: S.myStatus === "hidden", authorId: S.user.uid, authorName: myName(), createdAt: now(), updatedAt: now() };
  if (DEMO) {
    const id = "local" + Math.random().toString(36).slice(2, 9);
    S.entries.unshift({ id, ...full });
    render(); refreshOpenDialogs();
    return id;
  }
  return (await fb.addDoc(fb.collection(db, "entries"), full)).id;
}

// patch: fields to change. A value of null removes that field.
async function updateEntry(id, patch) {
  if (DEMO) {
    const e = S.entries.find((x) => x.id === id);
    for (const [k, v] of Object.entries(patch)) { if (v === null) delete e[k]; else e[k] = v; }
    e.updatedAt = new Date();
    render(); refreshOpenDialogs();
    return;
  }
  const out = { updatedAt: fb.serverTimestamp() };
  for (const [k, v] of Object.entries(patch)) out[k] = v === null ? fb.deleteField() : v;
  await fb.updateDoc(fb.doc(db, "entries", id), out);
}

async function deleteEntry(id) {
  if (DEMO) { S.entries = S.entries.filter((e) => e.id !== id); render(); refreshOpenDialogs(); return; }
  await fb.deleteDoc(fb.doc(db, "entries", id));
}

// One line in the admin's matching report.
async function addLog(item) {
  const full = {
    type: item.type, entryId: item.entryId || "", groupId: item.groupId || "",
    title: (item.title || "").slice(0, 120), matchedTitle: (item.matchedTitle || "").slice(0, 120),
    matchedAuthor: (item.matchedAuthor || "").slice(0, 60), reason: (item.reason || "").slice(0, 120),
    score: Number(item.score) || 0, pairKey: (item.pairKey || "").slice(0, 130),
    actorId: S.user.uid, actorName: myName(), reviewed: !!item.reviewed, createdAt: now(),
  };
  try {
    if (DEMO) { S.log.unshift({ id: "log" + Math.random().toString(36).slice(2, 9), ...full }); renderAccount(); if ($("#admin").open) renderAdmin(); return; }
    await fb.addDoc(fb.collection(db, "matchLog"), full);
  } catch (e) { console.warn("matchLog", e.message); } // the report is helpful, never required
}

async function updateLog(id, patch) {
  if (DEMO) { Object.assign(S.log.find((l) => l.id === id), patch); renderAdmin(); renderAccount(); return; }
  await fb.updateDoc(fb.doc(db, "matchLog", id), patch);
}

// Posting, with matching. Returns a short message for the toast.
async function postEntry(data) {
  const match = findMatch(data);
  if (!match) {
    const id = await addEntry(data);
    report("post", `${myName()} posted “${data.title}”`, entryUrl(id));
    return "Posted";
  }

  const others = groupMembers(match.key);
  const mine = others.find((e) => e.authorId === S.user.uid);
  const logBase = { groupId: match.key, title: data.title, matchedTitle: match.entry.title,
                    matchedAuthor: match.entry.authorName, reason: match.reason, score: match.score };

  // Already recommended it yourself: fold the new words into your earlier post.
  if (mine) {
    await updateEntry(mine.id, mergeInto(mine, data));
    await addLog({ ...logBase, type: "merged-own", entryId: mine.id });
    report("post", `${myName()} added to their post about “${mine.title}”`, entryUrl(mine.id));
    return `Added to your earlier post about ${mine.title}`;
  }

  const id = await addEntry({ ...data, groupId: match.key });
  await addLog({ ...logBase, type: "auto-grouped", entryId: id });
  report("post", `${myName()} posted “${data.title}”, grouped with ${match.entry.authorName}'s`, entryUrl(id));
  const who = [...new Set(others.map((e) => e.authorName))];
  return `Posted. ${names(who)} recommended this too.`;
}

// Combines a second post by the same person into their first.
function mergeInto(old, data) {
  const story = !old.story ? data.story
    : data.story && !old.story.includes(data.story) ? `${old.story}\n\n${data.story}`.slice(0, 4000)
    : old.story;
  const seen = new Set(), links = [];
  for (const l of [...entryLinks(old), ...data.links]) {
    const k = linkKey(l) || l;
    if (!seen.has(k) && links.length < MAX_LINKS) { seen.add(k); links.push(l); }
  }
  const patch = { story, links, link: links[0] || "" };
  const photos = [...new Set([...entryImages(old), ...(data.images || [])])].slice(0, MAX_PHOTOS);
  if (photos.length) { patch.images = photos; patch.imageUrl = photos[0]; }
  if (!old.place && data.place) patch.place = data.place;
  if (!old.year && data.year) patch.year = data.year;
  return patch;
}

// Saving an edit. An entry that isn't in a group yet gets a chance to join one.
async function saveEdit(id, data) {
  const old = S.entries.find((e) => e.id === id);
  const alone = !old.groupId && groupMembers(old.id).length === 1;
  const match = alone ? findMatch(data, id) : null;
  if (match && !groupMembers(match.key).some((e) => e.authorId === old.authorId)) {
    await updateEntry(id, { ...data, groupId: match.key });
    await addLog({ type: "auto-grouped", entryId: id, groupId: match.key, title: data.title,
      matchedTitle: match.entry.title, matchedAuthor: match.entry.authorName, reason: match.reason + " (after an edit)", score: match.score });
    return "Saved, and grouped with " + match.entry.authorName + "'s";
  }
  await updateEntry(id, data);
  return "Saved";
}

// +1 from a group's detail view: a short entry that joins the group directly.
async function plusOne(g, note) {
  const lead = g.head;
  const data = { title: lead.title, categoryId: lead.categoryId, place: lead.place || "", story: note.trim().slice(0, 4000),
                 link: "", links: [], imageUrl: "", groupId: g.key };
  if (lead.year) data.year = lead.year;
  const id = await addEntry(data);
  await addLog({ type: "plus-one", entryId: id, groupId: g.key, title: lead.title, matchedTitle: lead.title,
                 matchedAuthor: g.list[0].authorName, reason: note.trim() ? "+1 with a note" : "+1", score: 1, reviewed: true });
  report("plus-one", `${myName()} gave a +1 to “${lead.title}”${note.trim() ? `: ${note.trim()}` : ""}`, entryUrl(id));
}

// A small marker on hidden posts, for the two people who can see them.
function hiddenTag(x) {
  if (!x.hidden) return null;
  const text = S.isAdmin ? "hidden" : `hidden: only you and ${site.ownerName} can see this`;
  return h("span", { class: "hidden-inline", title: "Not shown to other visitors" }, text);
}

// Admin: hide or show one post.
async function setPostHidden(id, hidden) {
  await updateEntry(id, { hidden });
}

// Admin: change a person's status. "hidden" and "blocked" hide all their posts; "ok" shows them again.
async function setPersonStatus(person, status) {
  if (DEMO) {
    const p = S.people.find((x) => x.id === person.id);
    if (p) p.status = status; else S.people.push({ ...person, status });
  } else {
    await fb.setDoc(fb.doc(db, "people", person.id), { status }, { merge: true });
  }
  const hide = status !== "ok";
  for (const e of S.entries.filter((x) => x.authorId === person.id && !!x.hidden !== hide)) await updateEntry(e.id, { hidden: hide });
  renderAdmin();
}

// Admin: delete every post by one person.
async function deleteAllPosts(person) {
  for (const e of S.entries.filter((x) => x.authorId === person.id)) await deleteEntry(e.id);
  renderAdmin();
}

// Everyone who has signed in, plus older authors who haven't signed in since people records began.
function peopleRows() {
  const rows = new Map(S.people.map((p) => [p.id, { ...p }]));
  for (const e of S.entries) if (!rows.has(e.authorId)) rows.set(e.authorId, { id: e.authorId, name: e.authorName, email: "", status: "ok", noRecord: true });
  for (const r of rows.values()) r.posts = S.entries.filter((e) => e.authorId === r.id).length;
  const rank = { blocked: 0, hidden: 1, ok: 2 };
  return [...rows.values()].sort((a, b) => (rank[a.status] ?? 2) - (rank[b.status] ?? 2) || ms(b.joinedAt) - ms(a.joinedAt));
}

// Admin: take one entry out of its group. If it's the entry the others are keyed to,
// the others move to a new key so they stay together.
async function splitOut(entryId) {
  const e = S.entries.find((x) => x.id === entryId);
  const key = groupKey(e);
  const rest = groupMembers(key).filter((x) => x.id !== entryId);
  if (!rest.length) return;
  if (e.groupId && e.groupId !== e.id) {
    await updateEntry(e.id, { groupId: null });
  } else {
    const newKey = rest[0].id;
    for (const x of rest) await updateEntry(x.id, x.id === newKey ? { groupId: null } : { groupId: newKey });
    if (e.groupId) await updateEntry(e.id, { groupId: null });
  }
  await addLog({ type: "split", entryId, groupId: key, title: e.title, matchedTitle: rest[0].title,
                 matchedAuthor: e.authorName, reason: "split out by admin", reviewed: true });
}

// Admin: put everything in group `from` into group `into`.
async function joinGroups(into, from) {
  const moving = groupMembers(from);
  for (const x of moving) if (x.id !== into) await updateEntry(x.id, { groupId: into });
  const target = groupMembers(into)[0] || moving[0];
  await addLog({ type: "joined", entryId: moving[0]?.id, groupId: into, title: moving[0]?.title, matchedTitle: target?.title,
                 matchedAuthor: target?.authorName, reason: "grouped by admin", score: 1, reviewed: true });
}

async function suggestCategory(name) {
  const id = slug(name);
  if (!id) throw new Error("Type a category name first.");
  if (S.categories.some((c) => c.id === id)) throw new Error(`"${catName(id)}" already exists.`);
  if (DEMO) { S.categories.push({ id, name }); S.categories.sort(byCategory); return; }
  await fb.setDoc(fb.doc(db, "categories", id), {
    name,
    status: S.isAdmin ? "active" : "pending",
    suggestedBy: S.user.uid,
    suggestedByName: myName(),
    createdAt: fb.serverTimestamp(),
  });
}

async function uploadToCloudinary(file) {
  const body = new FormData();
  body.append("file", file);
  body.append("upload_preset", cloudinary.uploadPreset);
  // The folder and size limits are set on the upload preset in Cloudinary, not here.
  const res = await fetch(`https://api.cloudinary.com/v1_1/${cloudinary.cloudName}/image/upload`, { method: "POST", body });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error?.message || "Upload failed");
  return json.secure_url;
}

// ---------- 5. Rendering ----------
function showBanner(label, text, extra) {
  $("#banner").replaceChildren(h("div", { class: "banner" }, h("b", {}, label), text, extra || ""));
}

const unreviewed = () => S.log.filter((l) => !l.reviewed).length;

function renderAccount() {
  const nav = $("#acct");
  if (!S.user) {
    nav.replaceChildren(
      h("button", { class: "btn primary top-add", onclick: () => signIn("add"), title: "Sign in with Google, then add your favorite" }, "+ Add your favorite"),
      h("button", { class: "btn ghost", onclick: () => signIn() }, "Sign in with Google"));
    return;
  }
  const me = h("span", { class: "me" },
    isHttp(S.user.photoURL) ? h("img", { src: S.user.photoURL, alt: "", referrerpolicy: "no-referrer" }) : null,
    S.user.displayName || S.user.email);
  const waiting = S.pending.length + unreviewed();
  nav.replaceChildren(...[
    S.isMember ? h("button", { class: "btn primary top-add", onclick: () => openEditor() }, "+ Add a favorite") : null,
    h("button", { class: "btn ghost", onclick: () => { S.person = S.user.uid; render(); } }, "Mine"),
    S.isAdmin ? h("button", { class: "btn", onclick: openAdmin }, waiting ? `Admin (${waiting})` : "Admin") : null,
    me,
    h("button", { class: "btn ghost", onclick: () => DEMO ? toast("Demo mode: nothing to sign out of.") : fb.signOut(auth) }, "Sign out"),
  ].filter(Boolean));
}

const isNew = (e) => prevVisit && ms(e.createdAt) > prevVisit && e.authorId !== S.user?.uid;

function renderBanner() {
  const fresh = S.entries.filter(isNew).length;
  const freshNote = fresh ? ` ${fresh} new since your last visit, marked NEW.` : "";
  if (DEMO) {
    showBanner("Demo mode", "Sample favorites, and you're a sample admin. Posts stay in this tab only. Paste your Firebase settings into config.js to go live.");
  } else if (S.user && S.myStatus === "blocked") {
    showBanner("Read only", "Posting is turned off for this account. You can still browse.");
  } else if (S.user && !S.isMember) {
    showBanner("Almost in", `You're signed in as ${S.user.email}. Ask ${site.ownerName} to add that address so you can post.`);
  } else if (!S.user) {
    showBanner("Welcome",
      h("span", {}, "Favorites from a circle of friends, each with the story behind it. ",
        h("strong", {}, S.openEnrollment ? "Got one to share? Sign in with Google and add it. It takes a minute." : "Friends are invited to sign in with Google and add their own favorites."),
        freshNote),
      h("button", { class: "btn primary banner-cta", onclick: () => signIn("add") }, "Sign in with Google to add yours"));
  } else if (fresh) {
    showBanner("Since you were here", freshNote.trim());
  } else {
    $("#banner").replaceChildren();
  }
}

function renderChips() {
  const used = new Set(S.entries.map((e) => e.categoryId));
  const cats = S.categories.filter((c) => used.has(c.id));
  const groups = buildGroups();
  const count = (id) => groups.filter((g) => id === "all" || g.head.categoryId === id).length;
  const chip = (id, label) => h("button", {
    class: "chip", "aria-pressed": String(S.cat === id),
    onclick: () => { S.cat = id; render(); scrollTo({ top: 0, behavior: "smooth" }); },
  }, h("span", {}, label), h("span", { class: "n" }, count(id)));
  $("#chips").replaceChildren(chip("all", "Everything"), ...cats.map((c) => chip(c.id, c.name)));

  const pf = $("#personFilter");
  if (S.person) {
    const name = S.entries.find((e) => e.authorId === S.person)?.authorName || "this person";
    pf.replaceChildren(h("span", { class: "person" },
      `Showing favorites from ${S.user && S.person === S.user.uid ? "you" : name}`,
      h("button", { class: "btn ghost", onclick: () => { S.person = null; render(); } }, "Show everyone")));
  } else pf.replaceChildren();
}

// Groups that pass the category, person and search filters, in the chosen order.
function filteredGroups() {
  const q = S.q.trim().toLowerCase();
  const hit = (e) => [e.title, e.place, e.year, plainText(e.story), e.authorName, catName(e.categoryId)].join(" ").toLowerCase().includes(q);
  const groups = buildGroups().filter((g) =>
    (S.cat === "all" || g.head.categoryId === S.cat) &&
    (!S.person || g.list.some((e) => e.authorId === S.person)) &&
    (!q || g.list.some(hit)));
  const order = {
    newest: (a, b) => ms(b.list[0].createdAt) - ms(a.list[0].createdAt),
    active: (a, b) => b.latest - a.latest,
    most: (a, b) => b.people.length - a.people.length || b.latest - a.latest,
    az: (a, b) => normTitle(a.head.title).localeCompare(normTitle(b.head.title)),
  }[S.sort] || ((a, b) => b.latest - a.latest);
  return groups.sort(order);
}

// A round postmark: the category curves around the top of the ring, the site name around
// the bottom, and the month and year of the first post sit in the middle like a cancellation date.
// Built with SVG elements and textContent, so a category name can never inject markup.
const SVGNS = "http://www.w3.org/2000/svg";
function sv(tag, attrs = {}, text) {
  const el = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (text != null) el.textContent = text;
  return el;
}
let stampCount = 0;
function postmark(category, when) {
  const id = "pm" + (++stampCount);
  const label = String(category).toUpperCase();
  // Shrink long names so they always fit on the top arc (about 105 units long).
  const size = Math.min(10, 100 / (Math.max(label.length, 4) * 0.72)).toFixed(2);
  const d = toDate(when) || new Date();
  const month = d.toLocaleDateString("en-US", { month: "short" }).toUpperCase();
  const svg = sv("svg", { class: "postmark", viewBox: "0 0 100 100", "aria-hidden": "true", focusable: "false" });
  svg.append(
    sv("defs", {},),
    sv("circle", { cx: 50, cy: 50, r: 47, class: "pm-fill" }),
    sv("circle", { cx: 50, cy: 50, r: 46, class: "pm-ring pm-outer" }),
    sv("circle", { cx: 50, cy: 50, r: 28, class: "pm-ring" }),
  );
  const defs = svg.firstChild;
  defs.append(
    // Lettering sits in the band between the rings (radius 28 to 46).
    sv("path", { id: id + "t", d: "M 15,50 A 35,35 0 0,1 85,50" }),   // over the top: letters stand outward
    sv("path", { id: id + "b", d: "M 11,50 A 39,39 0 0,0 89,50" }),   // under the bottom: letters stand inward
  );
  const top = sv("text", { class: "pm-text", "font-size": size });
  const tp = sv("textPath", { href: "#" + id + "t", startOffset: "50%", "text-anchor": "middle" }, label);
  top.append(tp);
  const bottom = sv("text", { class: "pm-text pm-small", "font-size": "7" });
  bottom.append(sv("textPath", { href: "#" + id + "b", startOffset: "50%", "text-anchor": "middle" }, "★ " + site.name.toUpperCase() + " ★"));
  svg.append(top, bottom,
    sv("text", { x: 50, y: 50, class: "pm-date", "text-anchor": "middle" }, month),
    sv("text", { x: 50, y: 61, class: "pm-date pm-year", "text-anchor": "middle" }, String(d.getFullYear())),
  );
  return svg;
}

// Striped placeholder with the first letter, used when there's no photo or it won't load.
function noPic(e) {
  return h("div", { class: "nopic", "aria-hidden": "true" }, (e.title || "?").trim()[0].toUpperCase());
}

// An entry's photos: the newer "images" list, or the single "imageUrl" older posts have.
const MAX_PHOTOS = 8;
function entryImages(e) {
  const list = Array.isArray(e?.images) && e.images.length ? e.images : (e?.imageUrl ? [e.imageUrl] : []);
  return list.filter(isHttp);
}
// Every photo in a group, first poster's first, no repeats.
function groupImages(g) {
  const seen = new Set(), out = [];
  for (const e of [g.lead, ...g.list]) for (const u of entryImages(e)) if (!seen.has(u)) { seen.add(u); out.push(u); }
  return out;
}
function groupImage(g, w) {
  const first = groupImages(g)[0];
  if (first) return sized(first, w);
  return groupLinks(g).map(youTubeThumb).find(Boolean) || "";
}

function card(g) {
  const e = g.lead, t = g.head;
  const img = groupImage(g, 640);
  const n = g.people.length;
  const fresh = g.list.some(isNew);
  // First poster on one line; everyone who responded on the next.
  const responders = g.people.filter((p) => p !== e.authorName);
  const from = [
    h("div", { class: "from" }, `from ${e.authorName} · ${fmtDate(e.createdAt)}`),
    responders.length ? h("div", { class: "from also" }, (responders.length <= 3
      ? `+ ${names(responders)}` : `+ ${responders.slice(0, 2).join(", ")} and ${responders.length - 2} more`)) : null,
  ];
  return h("article", {
    class: "card" + (n > 1 ? " stack" : ""), tabindex: "0", role: "button",
    "aria-label": `${t.title}, ${catName(t.categoryId)}${n > 1 ? `, recommended by ${n} friends` : ""}`,
    onclick: () => openDetail(g.key),
    onkeydown: (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); openDetail(g.key); } },
  },
    img ? h("img", { class: "pic", src: img, alt: "", loading: "lazy", onerror: (ev) => ev.target.replaceWith(noPic(t)) }) : noPic(t),
    h("div", { class: "body" },
      h("h3", {}, t.title),
      metaLine(t) ? h("div", { class: "place" }, metaLine(t)) : null,
      e.story ? h("p", { class: "excerpt" }, plainText(e.story)) : null,
      from),
    postmark(catName(t.categoryId), g.list[0].createdAt),
    n > 1 ? h("span", { class: "count-stamp", title: `${n} friends recommend this` }, `×${n} friends`) : null,
    fresh ? h("span", { class: "new-stamp" }, "New") : null,
    g.list.every((x) => x.hidden) ? h("span", { class: "hidden-stamp" }, "Hidden") : null,
    groupImages(g).length > 1 ? h("span", { class: "photos-badge" }, `${groupImages(g).length} photos`) : null,
  );
}

function renderGrid() {
  const list = filteredGroups();
  const grid = $("#grid");
  if (!list.length) {
    const msg = S.entries.length
      ? "Nothing matches. Try another category or clear the search."
      : S.isMember ? "No favorites yet. Add the first one." : !S.user ? "No favorites posted yet. Sign in with Google to add the first one." : "No favorites posted yet.";
    grid.replaceChildren(h("div", { class: "empty" }, msg));
  } else {
    // Masonry that reads left to right: card 1, 2, 3 across the top, 4, 5, 6 next, each
    // dropped into its own column so the uneven heights still pack together.
    const n = gridColumns();
    const cols = Array.from({ length: n }, () => h("div", { class: "col" }));
    list.forEach((g, i) => cols[i % n].append(card(g)));
    grid.style.setProperty("--cols", n);
    grid.replaceChildren(...cols);
  }
  const people = new Set(S.entries.map((e) => e.authorId)).size;
  const things = buildGroups().length;
  $("#count").textContent = `${things} favorites from ${people} ${people === 1 ? "friend" : "friends"}`;
}

// How many columns fit: 1 on phones, 2 on narrow windows, 3 otherwise.
function gridColumns() {
  const w = $("#grid").clientWidth || innerWidth;
  return w < 560 ? 1 : w < 880 ? 2 : 3;
}
let lastCols = 0;
addEventListener("resize", () => { const n = gridColumns(); if (n !== lastCols) { lastCols = n; renderGrid(); } });

// The side panel's add button and invitation line.
function renderSide() {
  const btn = $("#sideAdd"), note = $("#sideNote");
  const blocked = S.user && S.myStatus === "blocked";
  btn.hidden = !!blocked || (S.user && !S.isMember);
  btn.onclick = () => (S.isMember ? openEditor() : signIn("add"));
  note.textContent = blocked ? "Posting is turned off for this account."
    : S.isMember ? "Share a place, a book, a song, a person you trust, and the story behind it."
    : S.user ? `Ask ${site.ownerName} to add ${S.user.email} so you can post.`
    : S.openEnrollment ? "Anyone with a Google account can sign in and add a favorite."
    : "Friends are invited to sign in with Google and add their own favorites.";
}

function render() {
  renderSide();
  renderAccount();
  renderBanner();
  renderChips();
  renderGrid();
}

// Re-draw whichever dialog is open after the data changes underneath it.
function refreshOpenDialogs() {
  if ($("#detail").open && openKey) {
    const key = S.entries.some((e) => groupKey(e) === openKey) ? openKey
      : (S.entries.find((e) => e.id === openFocus) ? groupKey(S.entries.find((e) => e.id === openFocus)) : null);
    if (key) drawDetail(key, openFocus); else $("#detail").close();
  }
  if ($("#admin").open) renderAdmin();
}

// ---------- 6. Forms and dialogs ----------
let openKey = null, openFocus = null;

function openDetail(key, focusId = null) {
  if (!S.entries.some((e) => groupKey(e) === key)) return;
  drawDetail(key, focusId);
  const dlg = $("#detail");
  if (!dlg.open) dlg.showModal();
  if (focusId) document.getElementById("take-" + focusId)?.scrollIntoView({ block: "center" });
}

function drawDetail(key, focusId) {
  openKey = key; openFocus = focusId;
  const g = buildGroups(groupMembers(key))[0];
  const e = g.lead;
  const dlg = $("#detail");
  const img = groupImage(g, 1200);
  const { takes, nods } = takesAndNods(g);
  const iAmIn = S.user && g.list.some((x) => x.authorId === S.user.uid);
  const canAct = (x) => S.user && (S.user.uid === x.authorId || S.isAdmin);

  // Edit / delete / split controls for one entry.
  const controls = (x) => {
    let confirmDel = false;
    return [
      canAct(x) ? h("button", { class: "btn small", onclick: () => { dlg.close(); openEditor(x); } }, "Edit") : null,
      canAct(x) ? h("button", { class: "btn small danger", onclick: async (ev) => {
        if (!confirmDel) { confirmDel = true; ev.target.textContent = "Click again to delete"; return; }
        try { await deleteEntry(x.id); toast("Deleted"); } catch (err) { toast(err.message); }
      } }, "Delete") : null,
      S.isAdmin ? h("button", { class: "btn small ghost", title: "Admin: only you and the author will see it",
        onclick: async () => { try { await setPostHidden(x.id, !x.hidden); toast(x.hidden ? "Post visible again" : "Post hidden"); } catch (err) { toast(err.message); } } },
        x.hidden ? "Show post" : "Hide post") : null,
      S.isAdmin && g.list.length > 1 ? h("button", { class: "btn small ghost", title: "Admin: this isn't the same thing",
        onclick: async () => { try { await splitOut(x.id); toast("Split out"); } catch (err) { toast(err.message); } } }, "Split out") : null,
    ];
  };
  const byline = (x) => h("div", { class: "from" },
    h("a", { href: "#", onclick: (ev) => { ev.preventDefault(); dlg.close(); S.person = x.authorId; render(); } }, x.authorName),
    ` · ${fmtDate(x.createdAt)}`, isNew(x) ? h("span", { class: "new-inline" }, "new") : null, hiddenTag(x));

  // The +1 box, for members who haven't recommended this yet.
  const note = h("input", { maxlength: String(SHORT_NOTE), placeholder: "Add a few words (optional)", "aria-label": "Note with your +1" });
  const plusBox = S.isMember && !iAmIn ? h("form", { class: "plusone", onsubmit: async (ev) => {
    ev.preventDefault();
    try { await plusOne(g, note.value); toast("+1 added"); } catch (err) { toast(err.message); }
  } }, h("button", { class: "btn primary", type: "submit" }, "+1, me too"), note)
    : !S.user && !DEMO ? h("div", { class: "plusone" }, h("span", {}, "Love this one too?"),
        h("button", { class: "btn primary", onclick: () => { dlg.close(); signIn(g.key); } }, "Sign in with Google to +1 it"))
    : null;

  const links = groupLinks(g);
  dlg.replaceChildren(
    groupImages(g).length > 1 ? slideshow(groupImages(g), g.head.title)
      : img ? h("img", { class: "detail-img", src: img, alt: "", onerror: (ev) => ev.target.remove() }) : "",
    h("div", { class: "sheet-inner" },
      h("div", { class: "tagline" }, catName(g.head.categoryId)),
      h("h2", {}, g.head.title),
      metaLine(g.head) ? h("div", { class: "place" }, metaLine(g.head)) : null,
      g.people.length > 1 ? h("p", { class: "together" }, `Recommended by ${names(g.people)}`) : null,
      links.length ? h("div", { class: "row" },
        links.map((url, i) => h("a", { class: i === 0 ? "btn primary" : "btn", href: url, target: "_blank", rel: "noopener" }, linkLabel(url)))) : null,

      takes.map((x) => h("section", { class: "take" + (x.id === focusId ? " focus" : ""), id: "take-" + x.id },
        g.list.length > 1 ? byline(x) : null,
        x.story ? h("p", { class: "story" }, richText(x.story)) : null,
        g.list.length === 1 ? byline(x) : null,
        h("div", { class: "row" },
          h("button", { class: "btn small", onclick: () => share(x) }, "Copy share link"),
          controls(x)))),

      nods.length ? h("section", { class: "nods" },
        h("h3", {}, nods.length === 1 ? "Also recommended by" : `Also recommended by ${nods.length} friends`),
        h("ul", {}, nods.map((x) => h("li", { id: "take-" + x.id, class: x.id === focusId ? "focus" : "" },
          h("span", {}, h("b", {}, x.authorName), x.story ? h("span", {}, " — ", richText(x.story)) : " +1", hiddenTag(x)),
          h("span", { class: "row" }, controls(x)))))) : null,

      plusBox,
      h("div", { class: "row" }, h("button", { class: "btn ghost", onclick: () => dlg.close() }, "Close")),
    ),
  );
  history.replaceState(null, "", "#e=" + (focusId || e.id));
}
// A photo group on the reading page: swipe or use the arrows; it moves on by itself
// every few seconds until someone touches it (and never for people who turn off motion).
let slideTimer = null;
function slideshow(urls, title) {
  clearInterval(slideTimer);
  const track = h("div", { class: "slides", tabindex: "0", "aria-label": `${title}: ${urls.length} photos. Use the arrow keys to move between them.` },
    urls.map((u, i) => h("figure", { class: "slide" },
      h("img", { src: sized(u, 1200), alt: `${title}, photo ${i + 1} of ${urls.length}`, loading: i ? "lazy" : "eager",
        onerror: (ev) => ev.target.replaceWith(h("div", { class: "slide-missing" }, "This photo didn't load")) }))));
  const counter = h("span", { class: "slide-count", "aria-live": "polite" }, `1 / ${urls.length}`);
  const dots = urls.map((_, i) => h("button", { class: "dot", type: "button", "aria-label": `Photo ${i + 1}`, onclick: () => { stop(); go(i); } }));
  let at = 0;
  const go = (i) => { at = (i + urls.length) % urls.length; track.scrollTo({ left: at * track.clientWidth, behavior: "smooth" }); };
  const mark = () => {
    at = Math.round(track.scrollLeft / Math.max(1, track.clientWidth));
    counter.textContent = `${at + 1} / ${urls.length}`;
    dots.forEach((d, i) => d.setAttribute("aria-current", String(i === at)));
  };
  const stop = () => { clearInterval(slideTimer); slideTimer = null; };
  track.addEventListener("scroll", () => requestAnimationFrame(mark), { passive: true });
  track.addEventListener("pointerdown", stop);
  track.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowRight") { ev.preventDefault(); stop(); go(at + 1); }
    if (ev.key === "ArrowLeft") { ev.preventDefault(); stop(); go(at - 1); }
  });
  const box = h("div", { class: "slideshow" }, track,
    h("button", { class: "slide-nav prev", type: "button", "aria-label": "Previous photo", onclick: () => { stop(); go(at - 1); } }, "‹"),
    h("button", { class: "slide-nav next", type: "button", "aria-label": "Next photo", onclick: () => { stop(); go(at + 1); } }, "›"),
    h("div", { class: "slide-foot" }, h("div", { class: "dots" }, dots), counter));
  requestAnimationFrame(mark);
  if (!matchMedia("(prefers-reduced-motion: reduce)").matches) slideTimer = setInterval(() => go(at + 1), 4500);
  return box;
}

$("#detail").addEventListener("close", () => {
  clearInterval(slideTimer); slideTimer = null; openKey = null; openFocus = null; history.replaceState(null, "", location.pathname); });

async function share(e) {
  const url = `${location.origin}${location.pathname}#e=${e.id}`;
  try { await navigator.clipboard.writeText(url); toast("Link copied"); }
  catch { window.prompt("Copy this link:", url); }
}

let hashHandled = false;
function openFromHash() {
  if (hashHandled) return;
  const m = location.hash.match(/^#e=([\w-]+)/);
  const e = m && S.entries.find((x) => x.id === m[1]);
  if (e) { hashHandled = true; openDetail(groupKey(e), e.id); }
}

function fillCategorySelect(selected) {
  const sel = $("#fCat");
  const cats = S.categories.length ? S.categories : starterCategories.map((n) => ({ id: slug(n), name: n }));
  sel.replaceChildren(...cats.map((c) => h("option", { value: c.id }, c.name)));
  if (selected) sel.value = selected;
}

function openEditor(e = null) {
  S.editingId = e ? e.id : null;
  $("#editorTitle").textContent = e ? "Edit favorite" : "Add a favorite";
  $("#saveBtn").textContent = e ? "Save changes" : "Post it";
  fillCategorySelect(e?.categoryId);
  $("#fTitle").value = e?.title || "";
  $("#fPlace").value = e?.place || "";
  $("#fYear").value = e?.year ?? "";
  $("#fStory").value = e?.story || "";
  $("#fLinks").value = entryLinks(e).join("\n");
  $("#fImage").value = entryImages(e).join("\n");
  $("#formMsg").textContent = "";
  $("#suggestMsg").textContent = "";
  $("#helpBox").hidden = true;
  $("#helpBtn").setAttribute("aria-expanded", "false");
  $("#helpBtn").hidden = !helpEmail();
  updatePreview();
  $("#uploadBox").replaceChildren(cloudinary.cloudName && cloudinary.uploadPreset
    ? h("label", { for: "fFile", class: "upload-btn btn" }, "Upload a photo from your phone or computer",
        h("input", { id: "fFile", type: "file", accept: "image/*", multiple: "", class: "sr", onchange: onFile }))
    : "");
  $("#editor").showModal();
}

// Photo links typed so far, one per line.
const photoLines = () => $("#fImage").value.split(/\s+/).map((l) => l.trim()).filter(Boolean);

// Shows each photo under the box, or explains which one isn't a picture and why.
function updatePreview() {
  const lines = photoLines();
  const box = $("#fPreview");
  const msg = $("#formMsg");
  if (msg.dataset.photo) { msg.textContent = ""; delete msg.dataset.photo; }
  const good = lines.filter(isHttp);
  box.hidden = !good.length;
  const broken = [];
  const explain = () => {
    if (!broken.length) return;
    const url = broken[0];
    msg.dataset.photo = "1";
    msg.textContent = (lines.length > 1 ? `Photo ${lines.indexOf(url) + 1} isn't loading. ` : "") + (/wikipedia\.org\/wiki\//.test(url)
      ? "That's a Wikipedia page, not the picture. Click the image on Wikipedia, then right-click the big version and choose Copy Image Address. It should start with https://upload.wikimedia.org/"
      : "That link doesn't load as a picture. See the step-by-step directions just above.");
  };
  box.replaceChildren(...good.map((u, i) => h("img", { src: sized(u, 320), alt: `Photo ${i + 1}`, title: i === 0 ? "Cover photo" : `Photo ${i + 1}`,
    class: i === 0 ? "cover" : "", onerror: (ev) => { ev.target.classList.add("broken"); broken.push(u); explain(); } })));
}
$("#fImage").addEventListener("input", updatePreview);

// Uploads one or more photos to Cloudinary and adds each link as a new line in Photo links.
async function onFile(ev) {
  const room = MAX_PHOTOS - photoLines().length;
  const files = [...ev.target.files].slice(0, Math.max(0, room));
  ev.target.value = "";
  if (!files.length) { $("#formMsg").textContent = room <= 0 ? `That's already ${MAX_PHOTOS} photos, the most one favorite can have.` : ""; return; }
  const tooBig = files.find((f) => f.size > 10 * 1024 * 1024);
  if (tooBig) { $("#formMsg").textContent = `${tooBig.name} is over 10 MB. Try a smaller one.`; return; }
  $("#saveBtn").disabled = true;
  try {
    for (const [i, file] of files.entries()) {
      $("#formMsg").textContent = files.length > 1 ? `Uploading photo ${i + 1} of ${files.length}…` : "Uploading photo…";
      const url = await uploadToCloudinary(file);
      $("#fImage").value = [...photoLines(), url].join("\n");
      updatePreview();
    }
    $("#formMsg").textContent = "";
  } catch (err) {
    $("#formMsg").textContent = "Photo upload failed: " + err.message + ". Try again, or use Need help with a photo or link?";
  } finally {
    $("#saveBtn").disabled = false;
  }
}

$("#entryForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const links = $("#fLinks").value.split(/\s+/).map((l) => l.trim()).filter(Boolean);
  const images = photoLines();
  const imageUrl = images[0] || "";
  const badLink = links.find((l) => !isHttp(l) || l.length > 500);
  if (badLink) { $("#formMsg").textContent = `This link needs to start with https:// : ${badLink.slice(0, 60)}`; return; }
  if (links.length > MAX_LINKS) { $("#formMsg").textContent = `Up to ${MAX_LINKS} links, please. You have ${links.length}.`; return; }
  const badPhoto = images.find((u) => !isHttp(u) || u.length > 500);
  if (badPhoto) { $("#formMsg").textContent = `Photo links need to start with https:// : ${badPhoto.slice(0, 60)}`; return; }
  if (images.length > MAX_PHOTOS) { $("#formMsg").textContent = `Up to ${MAX_PHOTOS} photos, please. You have ${images.length}.`; return; }
  const yearText = $("#fYear").value.trim();
  const thisYear = new Date().getFullYear();
  if (yearText && !(/^\d{4}$/.test(yearText) && +yearText >= 1000 && +yearText <= thisYear + 5)) {
    $("#formMsg").textContent = `Year should be four digits, like 1966, and no later than ${thisYear + 5}.`;
    return;
  }
  const data = {
    title: $("#fTitle").value.trim(),
    categoryId: $("#fCat").value,
    place: $("#fPlace").value.trim(),
    story: $("#fStory").value.trim(),
    link: links[0] || "",   // first link, kept for older versions of the site
    links,
    imageUrl,   // the cover, kept for older versions of the site
    images,
  };
  if (yearText) data.year = Number(yearText);
  $("#saveBtn").disabled = true;
  $("#formMsg").textContent = "Saving…";
  try {
    const msg = S.editingId ? await saveEdit(S.editingId, data) : await postEntry(data);
    $("#editor").close();
    toast(msg);
  } catch (err) {
    $("#formMsg").textContent = err.code === "permission-denied"
      ? `You're not on the list yet. Ask ${site.ownerName} to add ${S.user.email}.`
      : "Couldn't save: " + err.message;
  } finally {
    $("#saveBtn").disabled = false;
  }
});
$("#cancelBtn").addEventListener("click", () => $("#editor").close());

// "Need help?" in the add/edit form: opens the person's own email, addressed to the owner,
// with what they've typed so far, and notes the request in the hub's activity feed.
const helpEmail = () => site.helpEmail || "";
function helpMessage() {
  const v = (id) => $(id).value.trim();
  const lines = [
    `Hi ${site.ownerName},`,
    "",
    `I need help with: ${v("#helpWhat").toLowerCase()}.`,
    "",
    "(Say what happened or what you expected here.)",
    "",
    "--- What I'm posting ---",
    `Title: ${v("#fTitle") || "(not filled in yet)"}`,
    `Category: ${catName($("#fCat").value)}`,
    `Links: ${v("#fLinks").replace(/\s+/g, " ") || "(none)"}`,
    `Photo links: ${photoLines().join(" ") || "(none)"}`,
    $("#formMsg").textContent ? `Message on screen: ${$("#formMsg").textContent}` : "",
    `Signed in as: ${S.user?.email || "not signed in"}`,
  ].filter((l) => l !== null);
  return { subject: `${site.name} help: ${v("#helpWhat").toLowerCase()}`, body: lines.join("\n") };
}
function updateHelpLink() {
  const { subject, body } = helpMessage();
  $("#helpMail").href = `mailto:${encodeURIComponent(helpEmail())}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}
$("#helpBtn").addEventListener("click", () => {
  const box = $("#helpBox");
  box.hidden = !box.hidden;
  $("#helpBtn").setAttribute("aria-expanded", String(!box.hidden));
  $("#helpOwner").textContent = site.ownerName;
  $("#helpNote").textContent = helpEmail() ? `It goes to ${helpEmail()}.` : "";
  if (!box.hidden) updateHelpLink();
});
$("#helpWhat").addEventListener("change", updateHelpLink);
$("#helpMail").addEventListener("click", () => {
  updateHelpLink();   // pick up anything typed since the box opened
  if (!DEMO) window.hub?.activity?.("help", `${myName()} asked for help: ${$("#helpWhat").value.toLowerCase()}`, { actor: myName() });
  $("#helpNote").textContent = `If no email window opened, write to ${helpEmail()} from your usual email.`;
});


// Turns the selected words into a link: [words](https://…). With nothing selected,
// it inserts "link text" ready to type over.
function linkSelection() {
  const t = $("#fStory");
  const { selectionStart: a, selectionEnd: b, value: v } = t;
  const words = v.slice(a, b).trim() || "link text";
  let url = (window.prompt(`Paste the web address for “${words}”`, "https://") || "").trim();
  if (!url || url === "https://") { t.focus(); return; }
  if (!/^https?:\/\//i.test(url)) url = "https://" + url;
  url = url.replace(/ /g, "%20").replace(/\(/g, "%28").replace(/\)/g, "%29");   // keeps Wikipedia-style addresses working
  const md = `[${words}](${url})`;
  t.value = v.slice(0, a) + md + v.slice(b);
  t.focus();
  t.setSelectionRange(a + 1, a + 1 + words.length);   // the words stay selected, easy to retype
}

// Bold, italic and link: the B, I and Link buttons, or Cmd/Ctrl+B, +I and +K in the story box.
$("#boldBtn").addEventListener("click", () => wrapSelection("**"));
$("#italicBtn").addEventListener("click", () => wrapSelection("*"));
$("#linkBtn").addEventListener("click", linkSelection);
$("#fStory").addEventListener("keydown", (ev) => {
  if (!(ev.metaKey || ev.ctrlKey)) return;
  const k = ev.key.toLowerCase();
  if (k === "b") { ev.preventDefault(); wrapSelection("**"); }
  if (k === "i") { ev.preventDefault(); wrapSelection("*"); }
  if (k === "k") { ev.preventDefault(); linkSelection(); }
});

$("#suggestBtn").addEventListener("click", async () => {
  const name = $("#fNewCat").value.trim();
  const msg = $("#suggestMsg");
  try {
    await suggestCategory(name);
    $("#fNewCat").value = "";
    msg.textContent = S.isAdmin ? `Added "${name}".` : `Sent "${name}" to ${site.ownerName} for approval. Post under Other for now.`;
    if (S.isAdmin) setTimeout(() => fillCategorySelect(slug(name)), 600);
  } catch (err) {
    msg.textContent = err.code === "permission-denied" ? "Only friends on the list can suggest categories." : err.message;
  }
});

// Search, sort, surprise, home link.
$("#q").addEventListener("input", (e) => { S.q = e.target.value; renderGrid(); });
$("#sort").addEventListener("change", (e) => { S.sort = e.target.value; renderGrid(); });
$("#surprise").addEventListener("click", () => {
  const list = filteredGroups();
  if (!list.length) { toast("Nothing to pick from. Clear the filters first."); return; }
  openDetail(list[Math.floor(Math.random() * list.length)].key);
});
$("#home").addEventListener("click", (e) => { e.preventDefault(); S.cat = "all"; S.person = null; S.q = ""; $("#q").value = ""; render(); });

// ---------- 7. Admin panel ----------
// Category approvals, who can post, and the matching report.
function openAdmin() { renderAdmin(); $("#admin").showModal(); }

// ---------- Contributors (admin) ----------
// Everyone who has added something: what, when, and how it landed with others.
// Kinds of entry: a "find" starts a favorite; a "write-up" is a full response to someone
// else's find; a "+1" is a short response (SHORT_NOTE characters or fewer).
let openContributor = null;   // the person whose history is expanded

function contributorStats() {
  const groups = buildGroups();
  const byGroup = new Map(groups.map((g) => [g.key, g]));
  const rows = new Map();
  const row = (id, name) => {
    if (!rows.has(id)) {
      const p = S.people.find((x) => x.id === id);
      rows.set(id, { id, name: p?.name || name, email: p?.email || "", status: p?.status || "ok", joinedAt: p?.joinedAt,
        finds: 0, writeups: 0, plusOnes: 0, received: 0, items: [], cats: new Map(), first: Infinity, last: 0 });
    }
    return rows.get(id);
  };
  for (const e of S.entries) {
    const g = byGroup.get(groupKey(e));
    const r = row(e.authorId, e.authorName);
    const kind = g.lead === e ? "find" : plainText(e.story).length > SHORT_NOTE ? "write-up" : "+1";
    if (kind === "find") { r.finds++; r.received += g.people.length - 1; }
    else if (kind === "write-up") r.writeups++;
    else r.plusOnes++;
    const t = ms(e.createdAt);
    r.first = Math.min(r.first, t); r.last = Math.max(r.last, t);
    const cat = catName(g.head.categoryId);
    r.cats.set(cat, (r.cats.get(cat) || 0) + 1);
    r.items.push({ e, g, kind, t, cat, others: g.people.length - 1 });
  }
  for (const r of rows.values()) {
    r.items.sort((a, b) => b.t - a.t);
    r.topCats = [...r.cats.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([c]) => c);
    r.total = r.items.length;
    if (!isFinite(r.first)) r.first = 0;
  }
  return [...rows.values()].sort((a, b) => b.last - a.last);
}

const firstName = (name) => String(name || "friend").split(" ")[0];
const monthYear = (t) => new Date(t).toLocaleDateString(undefined, { month: "long", year: "numeric" });

// A thank-you note built from the person's own contributions.
function thankYou(r) {
  const finds = r.items.filter((i) => i.kind === "find");
  const titles = finds.slice(0, 3).map((i) => i.g.head.title);
  const best = [...finds].sort((a, b) => b.others - a.others)[0];
  const parts = [`Hi ${firstName(r.name)},`, ""];
  let p1 = `Thank you for adding to ${site.name}!`;
  if (finds.length) p1 += ` Since ${monthYear(r.first)}, you've shared ${finds.length} favorite${finds.length === 1 ? "" : "s"}` +
    (titles.length ? `, including ${names(titles)}.` : ".");
  else p1 += ` Since ${monthYear(r.first)}, you've been backing up other people's favorites.`;
  parts.push(p1);
  const extras = [];
  if (best && best.others > 0) extras.push(`Your pick of ${best.g.head.title} has been seconded by ${best.others} ${best.others === 1 ? "friend" : "friends"}.`);
  const backed = r.plusOnes + r.writeups;
  if (backed === 1) extras.push("You've also backed up someone else's recommendation, which is exactly what keeps it fun.");
  else if (backed > 1) extras.push(`You've also backed up ${backed} of other people's recommendations, which is exactly what keeps it fun.`);
  if (r.topCats.length) extras.push(`I'm noticing you have a great eye for ${r.topCats.slice(0, 2).map((c) => c.toLowerCase()).join(" and ")}.`);
  if (extras.length) parts.push("", extras.join(" "));
  parts.push("", "Thanks for making it worth visiting. Keep them coming!", "", site.ownerName);
  return parts.join("\n");
}

function openContributors() { openContributor = null; renderContributors(); $("#contribs").showModal(); }

function renderContributors() {
  const dlg = $("#contribs");
  const rows = contributorStats();
  const all = rows.reduce((a, r) => ({ finds: a.finds + r.finds, plus: a.plus + r.plusOnes + r.writeups }), { finds: 0, plus: 0 });
  const month = Date.now() - 30 * 864e5;
  const active = rows.filter((r) => r.last > month).length;
  const stat = (k, v) => h("div", { class: "cstat" }, h("div", { class: "v" }, v), h("div", { class: "k" }, k));

  const detail = (r) => {
    const msg = h("textarea", { rows: "11", "aria-label": `Thank-you message for ${r.name}` });
    msg.value = thankYou(r);
    const mail = h("a", { class: "btn primary", href: "#", onclick: (ev) => {
      if (!r.email) { ev.preventDefault(); toast("No email on file for this person yet."); return; }
      ev.currentTarget.href = `mailto:${encodeURIComponent(r.email)}?subject=${encodeURIComponent(`Thank you for adding to ${site.name}`)}&body=${encodeURIComponent(msg.value)}`;
    } }, r.email ? `Email ${firstName(r.name)}` : "No email on file");
    return h("div", { class: "cdetail" },
      h("div", { class: "ctimeline" },
        h("h3", {}, `Everything ${firstName(r.name)} added`),
        h("ul", {}, r.items.map((i) => h("li", {},
          h("span", { class: "when" }, fmtDate(i.e.createdAt)),
          h("span", { class: "kind k-" + i.kind.replace(/[^a-z]/g, "") }, i.kind),
          h("a", { href: "#", onclick: (ev) => { ev.preventDefault(); dlg.close(); openDetail(i.g.key, i.e.id); } }, i.g.head.title),
          h("span", { class: "why" }, ` · ${i.cat}`, i.kind === "find" && i.others ? ` · seconded by ${i.others}` : "", i.e.hidden ? " · hidden" : "")))),
      ),
      h("div", { class: "cthanks" },
        h("h3", {}, "Say thanks"),
        h("p", { class: "hint" }, "Written from their own contributions. Edit anything before sending."),
        msg,
        h("div", { class: "row" }, mail,
          h("button", { class: "btn", onclick: () => { msg.value = thankYou(r); } }, "Start over"))));
  };

  dlg.replaceChildren(h("div", { class: "sheet-inner admin contribs" },
    h("div", { class: "row", style: "justify-content:space-between" },
      h("h2", {}, "Contributors"),
      h("button", { class: "btn", onclick: () => { dlg.close(); openAdmin(); } }, "← Back to Admin")),
    h("div", { class: "cstats" },
      stat("Contributors", rows.length), stat("Active in the last 30 days", active),
      stat("Favorites found", all.finds), stat("+1s and write-ups", all.plus)),
    rows.length ? h("div", { class: "tablewrap" }, h("table", { class: "ctable" },
      h("thead", {}, h("tr", {}, ["Who", "Joined", "Finds", "Write-ups", "+1s", "Seconded", "Favorite topics", "Last active", ""].map((t) => h("th", { scope: "col" }, t)))),
      h("tbody", {}, rows.map((r) => [
        h("tr", { class: openContributor === r.id ? "open" : "" },
          h("td", {}, h("b", {}, r.name), r.status !== "ok" ? h("span", { class: "status-tag" }, r.status) : null, r.email ? h("div", { class: "why" }, r.email) : null),
          h("td", {}, r.joinedAt ? fmtDate(r.joinedAt) : fmtDate(r.first)),
          h("td", { class: "num" }, r.finds), h("td", { class: "num" }, r.writeups), h("td", { class: "num" }, r.plusOnes),
          h("td", { class: "num", title: "+1s and write-ups their finds received" }, r.received),
          h("td", {}, r.topCats.join(", ") || "—"),
          h("td", {}, r.last ? fmtDate(r.last) : "—"),
          h("td", {}, h("button", { class: "btn small" + (openContributor === r.id ? " primary" : ""), "aria-expanded": String(openContributor === r.id),
            onclick: () => { openContributor = openContributor === r.id ? null : r.id; renderContributors(); } },
            openContributor === r.id ? "Close" : "History and thanks"))),
        openContributor === r.id ? h("tr", { class: "cdetail-row" }, h("td", { colspan: "9" }, detail(r))) : null,
      ])))) : h("p", { class: "hint" }, "Nobody has posted yet."),
    h("div", { class: "row" }, h("button", { class: "btn", onclick: () => dlg.close() }, "Done")),
  ));
}

const LOG_TEXT = {
  "auto-grouped": (l) => [h("b", {}, l.actorName), ` posted “${l.title}”, grouped with ${l.matchedAuthor}'s “${l.matchedTitle}”`],
  "merged-own":   (l) => [h("b", {}, l.actorName), ` posted “${l.title}” again; added to their earlier “${l.matchedTitle}”`],
  "plus-one":     (l) => [h("b", {}, l.actorName), ` gave a +1 to ${l.matchedAuthor}'s “${l.matchedTitle}”`],
  "split":        (l) => [h("b", {}, l.actorName), ` split “${l.title}” out of “${l.matchedTitle}”`],
  "joined":       (l) => [h("b", {}, l.actorName), ` grouped “${l.title}” with “${l.matchedTitle}”`],
  "not-same":     (l) => [h("b", {}, l.actorName), ` marked “${l.title}” and “${l.matchedTitle}” as different`],
};

// Pairs of separate groups that might be the same thing, for the admin to decide.
function possibleMatches() {
  const dismissed = new Set(S.log.filter((l) => l.type === "not-same").map((l) => l.pairKey));
  const groups = buildGroups();
  const out = [];
  for (let i = 0; i < groups.length; i++) for (let j = i + 1; j < groups.length; j++) {
    const A = groups[i], B = groups[j];
    const pairKey = [A.key, B.key].sort().join("|");
    if (dismissed.has(pairKey)) continue;
    let best = { score: 0 };
    for (const x of A.list) for (const y of B.list) { const m = compare(x, y); if (m.score > best.score) best = m; }
    if (best.score >= MAYBE_MATCH) out.push({ A, B, pairKey, ...best });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 25);
}

function renderAdmin() {
  const dlg = $("#admin");
  const missingStarters = starterCategories.filter((n) => !S.categories.some((c) => c.id === slug(n)));
  const emailInput = h("input", { id: "aEmail", type: "email", placeholder: "friend@gmail.com", autocomplete: "off" });
  const noteInput = h("input", { id: "aNote", maxlength: "80", placeholder: "Name or note (optional)" });
  const act = (fn) => async (...args) => { try { await fn(...args); } catch (e) { toast(e.message); } };
  const live = (fn) => act(async (...a) => DEMO ? toast("Demo mode: connect Firebase to manage this.") : fn(...a));

  const fresh = S.log.filter((l) => !l.reviewed);
  const older = S.log.filter((l) => l.reviewed).slice(0, 60);
  const maybes = possibleMatches();
  const stillGrouped = (l) => { const e = S.entries.find((x) => x.id === l.entryId); return e && groupMembers(groupKey(e)).length > 1 ? e : null; };

  const logItem = (l) => {
    const e = stillGrouped(l);
    const unsure = l.score && l.score < 0.95 && l.type === "auto-grouped";
    return h("li", { class: unsure ? "unsure" : "" },
      h("span", {},
        h("span", { class: "when" }, fmtDate(l.createdAt)), " ",
        (LOG_TEXT[l.type] || LOG_TEXT["auto-grouped"])(l),
        l.reason && l.type !== "plus-one" && l.type !== "split" && l.type !== "joined"
          ? h("span", { class: "why" }, ` · ${l.reason}${l.score ? ` (${Math.round(l.score * 100)}%)` : ""}`) : null,
        !S.entries.some((x) => x.id === l.entryId) && l.type !== "not-same" ? h("span", { class: "why" }, " · since deleted") : null),
      h("span", { class: "row" },
        e ? h("button", { class: "btn small", onclick: () => { dlg.close(); openDetail(groupKey(e), e.id); } }, "Open") : null,
        e && (l.type === "auto-grouped" || l.type === "plus-one") ? h("button", { class: "btn small danger", onclick: act(async () => { await splitOut(e.id); await updateLog(l.id, { reviewed: true }); toast("Split out"); }) }, "Not the same") : null,
        !l.reviewed ? h("button", { class: "btn small primary", onclick: act(() => updateLog(l.id, { reviewed: true })) }, "Looks right") : null));
  };

  dlg.replaceChildren(h("div", { class: "sheet-inner admin" },
    h("h2", {}, "Admin"),
    h("div", { class: "row" },
      h("button", { class: "btn primary", onclick: () => { dlg.close(); openContributors(); } }, "Contributors and thank-yous")),
    HUB ? h("p", { class: "hint" }, h("a", { href: `${HUB}/admin.html?site=${encodeURIComponent(projectHub.site)}`, target: "_blank", rel: "noopener" },
      "Suggestions and activity for this site, in the project hub ↗")) : null,

    h("h3", {}, `Matching report${fresh.length ? ` · ${fresh.length} to look at` : ""}`),
    h("p", { class: "hint" }, "Posts about the same thing are grouped automatically. Each grouping is listed here. Amber ones were close calls."),
    fresh.length
      ? [h("ul", {}, fresh.map(logItem)),
         h("button", { class: "btn small", onclick: act(async () => { for (const l of fresh) await updateLog(l.id, { reviewed: true }); }) }, "Mark all as looked at")]
      : h("p", { class: "hint" }, "Nothing new."),
    older.length ? h("details", {}, h("summary", {}, `Earlier (${older.length})`), h("ul", {}, older.map(logItem))) : null,

    h("h3", {}, "Might be the same"),
    maybes.length
      ? h("ul", {}, maybes.map((m) => h("li", {},
          h("span", {}, `“${m.A.head.title}” (${names(m.A.people)}) and “${m.B.head.title}” (${names(m.B.people)})`,
            h("span", { class: "why" }, ` · ${m.reason} (${Math.round(m.score * 100)}%)`)),
          h("span", { class: "row" },
            h("button", { class: "btn small primary", onclick: act(() => {
              const [into, from] = m.A.list.length >= m.B.list.length ? [m.A.key, m.B.key] : [m.B.key, m.A.key];
              return joinGroups(into, from).then(() => toast("Grouped"));
            }) }, "Same thing"),
            h("button", { class: "btn small", onclick: act(() => addLog({ type: "not-same", pairKey: m.pairKey, title: m.A.head.title, matchedTitle: m.B.head.title, reviewed: true }).then(renderAdmin)) }, "Different")))))
      : h("p", { class: "hint" }, "No near-matches waiting."),

    h("h3", {}, "Category suggestions"),
    S.pending.length
      ? h("ul", {}, S.pending.map((c) => h("li", {},
          h("span", {}, `${c.name} — from ${c.suggestedByName || "a friend"}`),
          h("span", { class: "row" },
            h("button", { class: "btn small primary", onclick: live(() => fb.updateDoc(fb.doc(db, "categories", c.id), { status: "active" })) }, "Approve"),
            h("button", { class: "btn small danger", onclick: live(() => fb.deleteDoc(fb.doc(db, "categories", c.id))) }, "Decline")))))
      : h("p", { class: "hint" }, "No suggestions waiting."),

    missingStarters.length ? h("div", {},
      h("h3", {}, "Starter categories"),
      h("button", { class: "btn", onclick: live(async () => {
        for (const n of missingStarters) {
          await fb.setDoc(fb.doc(db, "categories", slug(n)), { name: n, status: "active", suggestedBy: S.user.uid, suggestedByName: "", createdAt: fb.serverTimestamp() });
        }
        toast(`Added ${missingStarters.length} categories`);
        renderAdmin();
      }) }, `Add ${missingStarters.length} starter categories`)) : null,

    h("h3", {}, "Who can post"),
    h("label", { class: "switch" },
      Object.assign(h("input", { type: "checkbox", onchange: live(async (ev) => {
        await fb.setDoc(fb.doc(db, "settings", "site"), { openEnrollment: ev.target.checked, updatedAt: fb.serverTimestamp() });
        toast(ev.target.checked ? "Anyone with a Google account can now post" : "Only friends on the list can post now");
      }) }), { checked: S.openEnrollment }),
      h("span", {}, h("b", {}, "Open sign-up: "), "anyone who signs in with Google can post. Off: only the friends listed below.")),

    h("h3", {}, `People (${peopleRows().length})`),
    h("p", { class: "hint" }, "Hide keeps someone posting, but only you and they see their posts. Block stops posting and hides everything they posted. Both can be undone."),
    h("ul", {}, peopleRows().map((p) => {
      let confirmDel = false;
      const me = S.user && p.id === S.user.uid;
      return h("li", { class: p.status !== "ok" ? "person-" + p.status : "" },
        h("span", {}, h("b", {}, p.name || "Someone"), p.email ? ` · ${p.email}` : "", ` · ${p.posts} post${p.posts === 1 ? "" : "s"}`,
          p.status !== "ok" ? h("span", { class: "status-tag" }, p.status) : null,
          p.noRecord ? h("span", { class: "why" }, " · hasn't signed in since sign-up tracking began") : null),
        me ? h("span", { class: "why" }, "you") : h("span", { class: "row" },
          p.status === "hidden" ? h("button", { class: "btn small", onclick: act(() => setPersonStatus(p, "ok").then(() => toast(`${p.name}'s posts are visible again`))) }, "Unhide")
            : p.status !== "blocked" ? h("button", { class: "btn small", onclick: act(() => setPersonStatus(p, "hidden").then(() => toast(`${p.name} is hidden`))) }, "Hide") : null,
          p.status === "blocked" ? h("button", { class: "btn small", onclick: act(() => setPersonStatus(p, "ok").then(() => toast(`${p.name} is unblocked`))) }, "Unblock")
            : h("button", { class: "btn small danger", onclick: act(() => setPersonStatus(p, "blocked").then(() => toast(`${p.name} is blocked`))) }, "Block"),
          p.posts ? h("button", { class: "btn small danger", onclick: act(async (ev) => {
            if (!confirmDel) { confirmDel = true; ev.target.textContent = `Click again to delete ${p.posts}`; return; }
            await deleteAllPosts(p); toast("Deleted");
          }) }, "Delete posts") : null));
    })),

    h("h3", {}, `Friends who can always post (${S.members.length})`),
    h("form", { class: "row", onsubmit: live(async (ev) => {
      const email = emailInput.value.trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { toast("Enter a full email address."); return; }
      await fb.setDoc(fb.doc(db, "members", email), { addedAt: fb.serverTimestamp(), note: noteInput.value.trim().slice(0, 80) });
      emailInput.value = ""; noteInput.value = "";
      toast("Added " + email);
    }) }, emailInput, noteInput, h("button", { class: "btn primary", type: "submit" }, "Add")),
    h("ul", {}, S.members.map((m) => h("li", {},
      h("span", {}, m.id + (m.note ? ` — ${m.note}` : "")),
      h("button", { class: "btn ghost", onclick: live(() => fb.deleteDoc(fb.doc(db, "members", m.id))) }, "Remove")))),

    h("div", { class: "row" }, h("button", { class: "btn", onclick: () => dlg.close() }, "Done")),
  ));
}
// Forms in the panel handle their own submit; stop the browser from also
// doing a full-page form submission.
$("#admin").addEventListener("submit", (e) => e.preventDefault());

// ---------- 8. Demo data ----------
function loadDemo() {
  S.user = { uid: "me", displayName: "You (demo)", email: "you@example.com", photoURL: "" };
  S.isAdmin = S.isMember = true;
  S.people = [
    { id: "a", name: "Sample friend", email: "sample@example.com", status: "ok", joinedAt: new Date(Date.now() - 20 * 864e5) },
    { id: "b", name: "Another friend", email: "another@example.com", status: "ok", joinedAt: new Date(Date.now() - 15 * 864e5) },
    { id: "c", name: "Third friend", email: "third@example.com", status: "ok", joinedAt: new Date(Date.now() - 10 * 864e5) },
  ];
  S.categories = ["Restaurants", "Places to visit", "Books", "Music", "Movies & TV", "Podcasts", "Services & trades", "Other"]
    .map((n) => ({ id: slug(n), name: n }));
  const d = (days) => new Date(Date.now() - days * 864e5);
  S.entries = [
    { id: "demo1", title: "Morning bakery on the square", categoryId: "restaurants", place: "Dijon, France", story: "Get there before 8 and order whatever just came out of the oven. The pain d'épices is the real thing.", links: [], imageUrl: "", authorId: "a", authorName: "Sample friend", createdAt: d(1) },
    { id: "demo2", title: "Lake loop at sunset", categoryId: "places-to-visit", place: "Waneka Lake, Lafayette CO", story: "An easy walk with the Flatirons going orange behind you. Bring a jacket; it drops ten degrees fast.", links: [], imageUrl: "", authorId: "b", authorName: "Another friend", createdAt: d(3) },
    { id: "demo3", title: "The Count of Monte Cristo", categoryId: "books", place: "Alexandre Dumas", year: 1844, story: "Twelve hundred pages that read like a weekend. Get the *Robin Buss* translation, **not** the old anonymous one.", links: [], imageUrl: "", authorId: "a", authorName: "Sample friend", createdAt: d(6) },
    { id: "demo4", title: "Kind of Blue", categoryId: "music", place: "Miles Davis", year: 1959, story: "Still the album I put on when people come over and nobody can agree. Liner notes: https://en.wikipedia.org/wiki/Kind_of_Blue.", links: ["https://en.wikipedia.org/wiki/Kind_of_Blue", "https://www.youtube.com/watch?v=ylXk1LBvIqU"], imageUrl: "", authorId: "c", authorName: "Third friend", createdAt: d(9) },
    { id: "demo4b", title: "Kind of Blue", categoryId: "music", place: "Miles Davis", year: 1959, story: "Yes. Side one, track one, every Sunday morning.", links: [], imageUrl: "", groupId: "demo4", authorId: "a", authorName: "Sample friend", createdAt: d(8) },
    { id: "demo5", title: "Honest mechanic", categoryId: "services-and-trades", place: "Boulder County", story: "Told me not to fix something. That's how you know.", links: [], imageUrl: "", authorId: "b", authorName: "Another friend", createdAt: d(14) },
    { id: "demo6", title: "Ninety-second pasta trick", categoryId: "other", place: "Home kitchen", story: "Save a cup of pasta water. Toss everything off the heat. Thank me later.", links: [], imageUrl: "", authorId: "c", authorName: "Third friend", createdAt: d(20) },
    { id: "demo7", title: "Count of Monte Cristo (2024 film)", categoryId: "movies-and-tv", place: "", year: 2024, story: "Three hours and it flies by.", links: [], imageUrl: "", authorId: "b", authorName: "Another friend", createdAt: d(4) },
  ];
}

// ---------- Start ----------
document.title = site.name;
$("#siteName").textContent = site.name;
$("#siteTag").textContent = site.tagline;
if (DEMO) {
  loadDemo();
  render();
  openFromHash();
  if (location.hash === "#admin") openAdmin();
} else {
  render();
  startFirebase().catch((e) => showBanner("Error", "Couldn't start Firebase: " + e.message));
}
