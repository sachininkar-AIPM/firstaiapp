// "Save to pictures" tab: copy photos from anywhere into
// <chosen folder>/pictures/YYYY/Mon/ (e.g. pictures/2023/Jun/), or
// pictures/Unsorted/ when no date is found, using the File System Access API.
//
// Safety rules:
// - Photos are copied; originals are never changed, moved or deleted.
// - Nothing is written until the user has seen the plan and confirmed it.
// - An existing file is never overwritten. If the same photo (same bytes) is
//   already in its folder, it's skipped; a different file with the same name
//   gets " (1)", " (2)", ...
// - A log of the planned copies is written into pictures/ before the first
//   copy, so a run can be undone later, even after the tab is closed. Undo
//   deletes only copies this run made, and only if they're unchanged.
import {
  browserTimeZone, confidencePill, el, evidenceDetails, folderChips, folderOrder, plural,
  postPreview, takenCell, thumbnail, UNSORTED,
} from "./common.js";

const ROOT_NAME = "pictures";
const IMAGE_EXT = /\.(jpe?g|jpe|heic|heif|png|tiff?|webp|gif|bmp|avif|dng|cr2|cr3|nef|arw|raf|orf|rw2|srw|pef)$/i;
const LOG_PREFIX = "photo-sort-log-";
const LOG_NAME = /^photo-sort-log-.+\.json$/;
const HEAD_BYTES = 1024 * 1024; // EXIF is normally within the first few KB
const MAX_FULL_BYTES = 50 * 1024 * 1024; // server's default per-file limit
const BATCH = 20;

const $ = (id) => document.getElementById(id);
const ui = {
  drop: $("sp-drop"),
  pickFiles: $("sp-pick-files"),
  pickFolder: $("sp-pick-folder"),
  filesInput: $("sp-files"),
  folderInput: $("sp-folder-input"),
  sourceInfo: $("sp-source-info"),
  clearSource: $("sp-clear-source"),
  unsupported: $("sp-unsupported"),
  chooseDest: $("sp-choose-dest"),
  destInfo: $("sp-dest"),
  status: $("sp-status"),
  progress: $("sp-progress"),
  undoOffer: $("sp-undo-offer"),
  result: $("sp-result"),
  plan: $("sp-plan"),
  summary: $("sp-summary"),
  folders: $("sp-folders"),
  rows: $("sp-rows"),
  copy: $("sp-copy"),
};

const canWrite = "showDirectoryPicker" in window;
const tz = browserTimeZone();
let sources = []; // File[]
let results = []; // preview result per source, same order
let destBase = null; // the folder the user picked to save into
let dest = null; // its "pictures" folder, once that exists (created on the first copy)
let destLabel = ROOT_NAME; // how to name it to the user, e.g. "Photos/pictures"
let objectUrls = [];
let busy = false;
let readToken = 0;

// ---------------------------------------------------------------- helpers

const setStatus = (text, isError = false) => {
  ui.status.textContent = text;
  ui.status.classList.toggle("error", isError);
};

const setProgress = (done, total) => {
  if (total == null) { ui.progress.hidden = true; return; }
  ui.progress.hidden = false;
  ui.progress.max = total;
  ui.progress.value = done;
};

const verb = (n, one, many) => (n === 1 ? one : many);
const notice = (kind, ...children) => el("div", { class: `notice ${kind}` }, ...children);
const isNotFound = (err) => err && (err.name === "NotFoundError" || err.name === "TypeMismatchError");
// Path of a chosen photo as the user knows it, e.g. "pics/trip/IMG_1.jpg".
const relPaths = new WeakMap(); // File -> path, for files read from a picked folder
const sourcePath = (f) => relPaths.get(f) || f.webkitRelativePath || f.name;

// True for "pics/pictures/2023/Jun/x.jpg": a file inside the chosen folder's own
// pictures folder, i.e. an earlier result, not a photo to sort.
const inOwnPictures = (path) => {
  const parts = path.split("/");
  return parts.length > 2 && parts[1].toLowerCase() === ROOT_NAME;
};

function refreshButtons() {
  const ready = !busy && destBase && sources.length && results.length === sources.length;
  ui.copy.disabled = !ready;
  ui.copy.textContent = `Copy ${plural(sources.length, "photo")} to ${destLabel}`;
  for (const b of [ui.pickFiles, ui.pickFolder, ui.clearSource, ui.chooseDest]) b.disabled = busy;
  ui.clearSource.hidden = !sources.length;
  ui.undoOffer.querySelectorAll("button").forEach((b) => { b.disabled = busy; });
}

const setBusy = (value) => { busy = value; refreshButtons(); };

async function getFileIfExists(dir, name) {
  try {
    return await (await dir.getFileHandle(name)).getFile();
  } catch (err) {
    if (err && err.name === "TypeMismatchError") return "folder";
    if (isNotFound(err)) return null;
    throw err;
  }
}

async function dirExists(dir, name) {
  try { await dir.getDirectoryHandle(name); return true; } catch (err) {
    if (isNotFound(err)) return false;
    throw err;
  }
}

// Walk (and optionally create) a "2023/Jun" path under `base`; records created paths.
async function getDir(base, path, { create = false, created = null } = {}) {
  let dir = base;
  let sofar = "";
  for (const part of path.split("/").filter(Boolean)) {
    sofar = sofar ? `${sofar}/${part}` : part;
    if (create && created && !(await dirExists(dir, part))) created.push(sofar);
    dir = await dir.getDirectoryHandle(part, { create });
  }
  return dir;
}

async function sameBytes(a, b) {
  if (a.size !== b.size) return false;
  const chunk = 4 * 1024 * 1024;
  for (let pos = 0; pos < a.size; pos += chunk) {
    const [x, y] = await Promise.all([
      a.slice(pos, pos + chunk).arrayBuffer(), b.slice(pos, pos + chunk).arrayBuffer(),
    ]);
    const [u, v] = [new Uint8Array(x), new Uint8Array(y)];
    for (let i = 0; i < u.length; i++) if (u[i] !== v[i]) return false;
  }
  return true;
}

// Pick the name to copy `file` as in `dir`: null if the same photo is already there,
// otherwise the first free name of "name", "name (1)", "name (2)", ...
async function targetName(dir, file, reserved) {
  const name = file.name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let i = 0; ; i++) {
    const candidate = i === 0 ? name : `${stem} (${i})${ext}`;
    const planned = reserved.get(candidate);
    if (planned) {
      if (await sameBytes(planned, file)) return null; // same photo picked twice
      continue;
    }
    const existing = await getFileIfExists(dir, candidate);
    if (existing === null) { reserved.set(candidate, file); return candidate; }
    if (existing !== "folder" && (await sameBytes(existing, file))) return null;
  }
}

// Copy `file` to dir/name; returns the copy's modified time, so undo can tell if it changed.
async function copyInto(dir, name, file) {
  const handle = await dir.getFileHandle(name, { create: true });
  try {
    const writable = await handle.createWritable();
    await file.stream().pipeTo(writable); // closes the writable on success
    const written = await handle.getFile();
    if (written.size !== file.size) throw new Error("copy is incomplete");
    return written.lastModified;
  } catch (err) {
    await dir.removeEntry(name).catch(() => {});
    throw err;
  }
}

async function removeEmptyDirs(paths) {
  for (const path of [...paths].sort((a, b) => b.length - a.length)) {
    const slash = path.lastIndexOf("/");
    try {
      const parent = await getDir(dest, slash < 0 ? "" : path.slice(0, slash));
      await parent.removeEntry(path.slice(slash + 1)); // fails if not empty: fine
    } catch { /* keep it */ }
  }
}

const logStamp = () => new Date().toISOString().replace(/\..+$/, "").replace(/:/g, "-");

async function writeJson(dir, name, data) {
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  await writable.write(JSON.stringify(data, null, 2));
  await writable.close();
}

async function readJson(dir, name) {
  return JSON.parse(await (await (await dir.getFileHandle(name)).getFile()).text());
}

// ---------------------------------------------------------------- choose photos

function addSources(fileList, { skipped = 0, inPictures = 0 } = {}) {
  const seen = new Set(sources.map((f) => `${sourcePath(f)}|${f.size}|${f.lastModified}`));
  for (const f of Array.from(fileList)) {
    if (inOwnPictures(sourcePath(f))) { inPictures++; continue; }
    if (!IMAGE_EXT.test(f.name)) { skipped++; continue; }
    const key = `${sourcePath(f)}|${f.size}|${f.lastModified}`;
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push(f);
  }
  ui.result.replaceChildren();
  readDates(skipped, inPictures);
}

// Read every photo in a picked folder and its subfolders, except its own
// "pictures" folder (earlier results) and hidden folders.
async function collectFolder(root) {
  const files = [];
  let skipped = 0;
  let inPictures = 0;
  const walk = async (dir, prefix, depth) => {
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === "directory") {
        if (name.startsWith(".")) continue;
        if (depth === 0 && name.toLowerCase() === ROOT_NAME) { inPictures++; continue; }
        await walk(handle, `${prefix}/${name}`, depth + 1);
      } else if (IMAGE_EXT.test(name)) {
        const file = await handle.getFile();
        relPaths.set(file, `${prefix}/${name}`);
        files.push(file);
        if (files.length % 200 === 0) setStatus(`Finding photos: ${files.length}`);
      } else if (!LOG_NAME.test(name)) {
        skipped++;
      }
    }
  };
  await walk(root, root.name, 0);
  return { files, skipped, inPictures };
}

async function pickSourceFolder() {
  if (busy) return;
  if (!canWrite) { ui.folderInput.click(); return; } // other browsers: read-only folder upload
  let picked;
  try {
    // Edit permission, because by default the photos are saved into this folder.
    picked = await window.showDirectoryPicker({ id: "photo-sort-source", mode: "readwrite" });
  } catch (err) {
    if (err && err.name === "AbortError") return;
    setStatus(err.message || String(err), true);
    return;
  }
  setBusy(true);
  let found;
  try {
    setStatus("Finding photos…");
    found = await collectFolder(picked);
    // Save into this folder's own pictures folder unless a destination was chosen already.
    if (!destBase) await setDest(picked, { auto: true });
  } catch (err) {
    setStatus(`Couldn't read that folder: ${err.message || err}`, true);
    return;
  } finally {
    setBusy(false);
  }
  setStatus("");
  addSources(found.files, { skipped: found.skipped, inPictures: found.inPictures ? 1 : 0 });
  await offerUndo();
}

function clearSources() {
  sources = [];
  results = [];
  readToken++;
  ui.filesInput.value = "";
  ui.folderInput.value = "";
  ui.sourceInfo.textContent = "No photos chosen yet.";
  hidePlan();
  setStatus("");
  setProgress(null);
  refreshButtons();
}

async function readDates(skippedNonPhotos = 0, inPictures = 0) {
  const token = ++readToken;
  const files = [...sources];
  const notes = [];
  if (skippedNonPhotos) notes.push(`${plural(skippedNonPhotos, "other file")} ignored`);
  if (inPictures) notes.push(`its own ${ROOT_NAME} folder left out`);
  ui.sourceInfo.textContent = `${plural(files.length, "photo")} chosen`
    + (notes.length ? ` (${notes.join("; ")})` : "") + ".";
  hidePlan();
  if (!files.length) { refreshButtons(); return; }
  setBusy(true);
  const out = new Array(files.length);
  try {
    setProgress(0, files.length);
    for (let start = 0; start < files.length; start += BATCH) {
      const batch = files.slice(start, start + BATCH);
      const body = await postPreview(batch.map((f) => ({
        blob: f.size > HEAD_BYTES ? f.slice(0, HEAD_BYTES) : f, name: f.name, lastModified: f.lastModified,
      })), tz);
      if (token !== readToken) return;
      body.images.forEach((img, i) => { out[start + i] = img; });
      const done = Math.min(start + BATCH, files.length);
      setStatus(`Reading dates: ${done} of ${files.length}`);
      setProgress(done, files.length);
    }
    // The first megabyte had no EXIF date: some formats keep it further in.
    const retry = files.map((_, i) => i).filter((i) =>
      !out[i].has_exif_date && files[i].size > HEAD_BYTES && files[i].size <= MAX_FULL_BYTES);
    for (const [n, i] of retry.entries()) {
      setStatus(`Looking deeper in ${files[i].name} (${n + 1} of ${retry.length})`);
      try {
        const body = await postPreview([{ blob: files[i], name: files[i].name, lastModified: files[i].lastModified }], tz);
        if (token !== readToken) return;
        if (!body.images[0].error) out[i] = body.images[0];
      } catch { /* keep the first result */ }
    }
    results = out;
    setStatus("");
    renderPlan();
  } catch (err) {
    if (token === readToken) setStatus(err.message || String(err), true);
  } finally {
    if (token === readToken) { setProgress(null); setBusy(false); }
  }
}

// ---------------------------------------------------------------- plan

const folderOf = (result) => result.folder || UNSORTED;

function hidePlan() {
  objectUrls.forEach(URL.revokeObjectURL);
  objectUrls = [];
  ui.rows.replaceChildren();
  ui.plan.hidden = true;
}

function renderPlan() {
  hidePlan();
  if (!sources.length || results.length !== sources.length) return;
  const counts = {};
  const order = sources.map((_, i) => i).sort((a, b) =>
    folderOrder(folderOf(results[a]), folderOf(results[b]))
    || sourcePath(sources[a]).localeCompare(sourcePath(sources[b])));
  for (const i of order) {
    const file = sources[i];
    const result = results[i];
    const folder = folderOf(result);
    counts[folder] = (counts[folder] || 0) + 1;
    const nameCell = el("td", {}, el("div", { class: "name" }, file.name));
    if (sourcePath(file) !== file.name) nameCell.append(el("div", { class: "meta" }, sourcePath(file)));
    nameCell.append(evidenceDetails(result) || "");
    ui.rows.append(el("tr", {},
      el("td", { class: "thumb" }, thumbnail(file, objectUrls)),
      nameCell,
      takenCell(result),
      el("td", { class: "mono" }, `${ROOT_NAME}/${folder}/`),
      el("td", {}, result.source || "No date found"),
      el("td", {}, confidencePill(result)),
    ));
  }
  folderChips(ui.folders, counts, `${ROOT_NAME}/`);

  const low = results.filter((r) => r.confidence === "low").length;
  const unsorted = counts[UNSORTED] || 0;
  const lines = [el("p", {}, el("strong", {},
    `${plural(sources.length, "photo")} will be copied into ${plural(Object.keys(counts).length, "folder")} under “${ROOT_NAME}”.`))];
  if (low) lines.push(el("p", {}, `${plural(low, "photo")} only ${verb(low, "has", "have")} the file's modified time `
    + "as a date, which is often when the file was copied rather than taken. Check those before copying."));
  if (unsorted) lines.push(el("p", {}, `${plural(unsorted, "photo")} ${verb(unsorted, "has", "have")} no date `
    + `and will go to “${ROOT_NAME}/${UNSORTED}”.`));
  lines.push(el("p", { class: "meta" }, "Your originals stay where they are. Nothing is overwritten: a photo "
    + "that's already in its folder is skipped, and you can undo the copy afterwards."));
  ui.summary.replaceChildren(notice(low ? "warn" : "", ...lines));
  ui.plan.hidden = false;
  refreshButtons();
}

// ---------------------------------------------------------------- destination

// Use `picked` as the place to save: its "pictures" folder, or itself if it's named so.
// Nothing is created here: a new pictures folder is made only when copying starts.
async function setDest(picked, { auto = false } = {}) {
  const notes = [];
  destBase = picked;
  if (picked.name.toLowerCase() === ROOT_NAME) {
    dest = picked;
    destLabel = picked.name;
    if (!auto) notes.push("the folder you chose");
  } else {
    const existed = await dirExists(picked, ROOT_NAME);
    dest = existed ? await picked.getDirectoryHandle(ROOT_NAME) : null;
    destLabel = `${picked.name}/${ROOT_NAME}`;
    if (!existed) notes.push("created when you copy");
  }
  if (auto) notes.push("from step 1; you can change it");
  ui.destInfo.textContent = destLabel + (notes.length ? ` (${notes.join("; ")})` : "");
  refreshButtons();
}

// Remove the pictures folder if this page created it and it's empty.
async function removeRootIfEmpty() {
  if (!dest || dest === destBase) return;
  try {
    await destBase.removeEntry(ROOT_NAME); // fails if not empty: fine
    dest = null;
  } catch { /* keep it */ }
}

async function chooseDest() {
  if (busy) return;
  let picked;
  try {
    picked = await window.showDirectoryPicker({ id: "photo-sort-dest", mode: "readwrite" });
  } catch (err) {
    if (err && err.name === "AbortError") return;
    setStatus(err.message || String(err), true);
    return;
  }
  try {
    await setDest(picked);
  } catch (err) {
    setStatus(`Couldn't open that folder: ${err.message || err}`, true);
    return;
  }
  ui.result.replaceChildren();
  refreshButtons();
  await offerUndo();
}

// ---------------------------------------------------------------- copy

async function copyAll() {
  if (busy || !destBase || !sources.length) return;
  const where = destLabel;
  if (!confirm(`Copy ${plural(sources.length, "photo")} into year and month folders in “${where}”?`)) return;
  setBusy(true);
  ui.result.replaceChildren();

  // 1. Create folders and decide each photo's name (or skip it as already there).
  let createdRoot = false;
  if (!dest) {
    try {
      dest = await destBase.getDirectoryHandle(ROOT_NAME, { create: true });
      createdRoot = true;
    } catch (err) {
      setStatus(`Couldn't create the ${ROOT_NAME} folder, so nothing was copied: ${err.message || err}`, true);
      setBusy(false);
      return;
    }
  }
  const created = [];
  const dirs = new Map();
  const reserved = new Map();
  const copies = [];
  let already = 0;
  try {
    setProgress(0, sources.length);
    for (const [i, file] of sources.entries()) {
      const folder = folderOf(results[i]);
      if (!dirs.has(folder)) {
        dirs.set(folder, await getDir(dest, folder, { create: true, created }));
        reserved.set(folder, new Map());
      }
      const name = await targetName(dirs.get(folder), file, reserved.get(folder));
      if (name === null) already++;
      else copies.push({ file, folder, name, to: `${folder}/${name}` });
      setStatus(`Checking ${ROOT_NAME}: ${i + 1} of ${sources.length}`);
      setProgress(i + 1, sources.length);
    }
  } catch (err) {
    await removeEmptyDirs(created);
    if (createdRoot) await removeRootIfEmpty();
    setStatus(`Couldn't prepare the folders, so nothing was copied: ${err.message || err}`, true);
    setProgress(null);
    setBusy(false);
    return;
  }

  // 2. Write the undo log before the first copy.
  const logName = `${LOG_PREFIX}${logStamp()}.json`;
  const log = {
    version: 2,
    kind: "copy",
    created_at: new Date().toISOString(),
    time_zone: tz,
    created_root: createdRoot,
    created_dirs: created,
    copies: copies.map(({ file, to }) => ({ from: sourcePath(file), to, size: file.size })),
  };
  if (copies.length) {
    try {
      await writeJson(dest, logName, log);
    } catch (err) {
      await removeEmptyDirs(created);
      if (createdRoot) await removeRootIfEmpty();
      setStatus(`Couldn't write the undo log, so nothing was copied: ${err.message || err}`, true);
      setProgress(null);
      setBusy(false);
      return;
    }
  }

  // 3. Copy.
  const done = [];
  const failed = [];
  setProgress(0, copies.length);
  for (const [i, c] of copies.entries()) {
    try {
      const modified = await copyInto(dirs.get(c.folder), c.name, c.file);
      done.push({ from: sourcePath(c.file), to: c.to, size: c.file.size, modified });
    } catch (err) {
      failed.push({ name: sourcePath(c.file), error: err.message || String(err) });
    }
    setStatus(`Copying: ${i + 1} of ${copies.length}`);
    setProgress(i + 1, copies.length);
  }

  // 4. Keep only what was actually copied in the log.
  try {
    if (done.length) await writeJson(dest, logName, { ...log, copies: done });
    else if (copies.length) await dest.removeEntry(logName);
  } catch { /* the planned list stays; undo skips what isn't there */ }
  if (!done.length) {
    await removeEmptyDirs(created);
    if (createdRoot) await removeRootIfEmpty();
  }

  setProgress(null);
  setStatus("");
  const renamed = done.filter((d) => !d.to.endsWith(`/${d.from.split("/").pop()}`)).length;
  const lines = [el("p", {}, el("strong", {}, done.length || failed.length
    ? `Copied ${plural(done.length, "photo")} to ${where}.`
    : `Nothing to copy: ${verb(already, "the photo is", `all ${already} photos are`)} already in ${where}.`))];
  if (already && (done.length || failed.length)) lines.push(el("p", {}, `${plural(already, "photo")} ${verb(already, "was", "were")} already there `
    + "with the same contents, so " + verb(already, "it was", "they were") + " skipped."));
  if (renamed) lines.push(el("p", {}, `${plural(renamed, "photo")} got a number added to ${verb(renamed, "its", "their")} `
    + "name, because a different file with the same name was already in the folder."));
  if (failed.length) {
    lines.push(el("p", {}, `${plural(failed.length, "photo")} couldn't be copied:`));
    lines.push(el("ul", {}, ...failed.slice(0, 20).map((f) => el("li", {}, `${f.name}: ${f.error}`))));
  }
  if (done.length) lines.push(el("p", { class: "meta" }, `A log of this copy was saved as ${ROOT_NAME}/${logName}.`));
  // Start fresh for the next batch; the result stays on screen.
  sources = [];
  results = [];
  hidePlan();
  ui.sourceInfo.textContent = "No photos chosen yet.";
  ui.result.replaceChildren(notice(failed.length ? "error" : "ok", ...lines));
  setBusy(false);
  await offerUndo();
}

// ---------------------------------------------------------------- undo

async function latestLog() {
  const names = [];
  for await (const [name, handle] of dest.entries()) {
    if (handle.kind === "file" && LOG_NAME.test(name)) names.push(name);
  }
  return names.sort().pop() || null;
}

async function offerUndo() {
  ui.undoOffer.replaceChildren();
  ui.undoOffer.hidden = true;
  if (!dest) return;
  const name = await latestLog();
  if (!name) return;
  let log;
  try { log = await readJson(dest, name); } catch { return; }
  if (log.kind !== "copy" || !Array.isArray(log.copies) || !log.copies.length) return;
  const when = log.created_at ? new Date(log.created_at).toLocaleString() : name;
  const btn = el("button", { class: "secondary", type: "button" }, "Undo that copy");
  btn.addEventListener("click", () => undo(name));
  ui.undoOffer.append(notice("",
    el("p", {}, `${plural(log.copies.length, "photo")} ${verb(log.copies.length, "was", "were")} copied here on ${when}. `
      + `Undo deletes those copies from ${destLabel}. The originals aren't affected.`),
    btn));
  ui.undoOffer.hidden = false;
  refreshButtons();
}

async function undo(logName) {
  if (busy) return;
  const log = await readJson(dest, logName);
  if (!confirm(`Delete the ${plural(log.copies.length, "photo")} copied into “${destLabel}” on `
    + `${new Date(log.created_at).toLocaleString()}? Your originals aren't affected.`)) return;
  setBusy(true);
  ui.result.replaceChildren();
  let removed = 0;
  let gone = 0;
  const kept = [];
  const failed = [];
  setProgress(0, log.copies.length);
  for (const [i, c] of log.copies.entries()) {
    try {
      const slash = c.to.lastIndexOf("/");
      const dir = await getDir(dest, c.to.slice(0, slash));
      const name = c.to.slice(slash + 1);
      const file = await getFileIfExists(dir, name);
      if (file === null) { gone++; continue; }
      // Changed since it was copied (size or modified time): leave it.
      if (file === "folder" || file.size !== c.size || (c.modified && file.lastModified !== c.modified)) {
        kept.push(c.to);
        continue;
      }
      await dir.removeEntry(name);
      removed++;
    } catch (err) {
      if (isNotFound(err)) { gone++; continue; }
      failed.push({ ...c, error: err.message || String(err) });
    } finally {
      setStatus(`Undoing: ${i + 1} of ${log.copies.length}`);
      setProgress(i + 1, log.copies.length);
    }
  }
  await removeEmptyDirs(log.created_dirs || []);
  if (failed.length) await writeJson(dest, logName, { ...log, copies: failed.map(({ error, ...c }) => c) });
  else await dest.removeEntry(logName).catch(() => {});
  if (!failed.length && log.created_root) await removeRootIfEmpty();

  setProgress(null);
  setStatus("");
  const lines = [el("p", {}, el("strong", {}, `Removed ${removed} ${verb(removed, "copy", "copies")} from ${destLabel}.`))];
  if (gone) lines.push(el("p", {}, `${plural(gone, "photo")} ${verb(gone, "was", "were")} already gone.`));
  if (kept.length) lines.push(el("p", {}, `${plural(kept.length, "photo")} changed since ${verb(kept.length, "it was", "they were")} `
    + "copied, so " + verb(kept.length, "it was", "they were") + " kept:"),
  el("ul", {}, ...kept.slice(0, 20).map((k) => el("li", { class: "mono" }, `${ROOT_NAME}/${k}`))));
  if (failed.length) {
    lines.push(el("p", {}, `${plural(failed.length, "photo")} couldn't be removed; Undo can be tried again:`));
    lines.push(el("ul", {}, ...failed.slice(0, 20).map((f) => el("li", {}, `${f.to}: ${f.error}`))));
  }
  ui.result.replaceChildren(notice(failed.length ? "error" : "ok", ...lines));
  setBusy(false);
  await offerUndo();
}

// ---------------------------------------------------------------- wire up

ui.pickFiles.addEventListener("click", () => ui.filesInput.click());
ui.pickFolder.addEventListener("click", pickSourceFolder);
ui.filesInput.addEventListener("change", () => { addSources(ui.filesInput.files); ui.filesInput.value = ""; });
ui.folderInput.addEventListener("change", () => { addSources(ui.folderInput.files); ui.folderInput.value = ""; });
ui.clearSource.addEventListener("click", clearSources);
ui.drop.addEventListener("click", () => ui.filesInput.click());
ui.drop.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); ui.filesInput.click(); } });
["dragenter", "dragover"].forEach((t) => ui.drop.addEventListener(t, (e) => { e.preventDefault(); ui.drop.classList.add("over"); }));
["dragleave", "drop"].forEach((t) => ui.drop.addEventListener(t, (e) => { e.preventDefault(); ui.drop.classList.remove("over"); }));
ui.drop.addEventListener("drop", (e) => { if (!busy) addSources(e.dataTransfer.files); });
ui.copy.addEventListener("click", copyAll);

if (canWrite) {
  ui.chooseDest.addEventListener("click", chooseDest);
} else {
  ui.unsupported.hidden = false;
  ui.chooseDest.hidden = true;
}
refreshButtons();
