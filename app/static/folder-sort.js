// "Sort a folder" tab: move the photos in a folder on this computer into
// YYYY/MM subfolders (or Unsorted), using the File System Access API.
//
// Safety rules:
// - Nothing moves until the user has seen the plan and confirmed it.
// - An existing file is never overwritten: a clashing name gets " (1)", " (2)"...
// - A log of every planned move is written to the folder *before* anything
//   moves, so a sort can be undone later, even after the tab is closed.
// - If the browser has no native move, a file is copied, the copy's size is
//   checked, and only then is the original removed. On any failure the
//   original stays where it was.
import {
  browserTimeZone, confidencePill, el, evidenceDetails, folderChips, plural, postPreview,
  takenCell, thumbnail, UNSORTED,
} from "./common.js";

const IMAGE_EXT = /\.(jpe?g|jpe|heic|heif|png|tiff?|webp|gif|bmp|avif|dng|cr2|cr3|nef|arw|raf|orf|rw2|srw|pef)$/i;
const LOG_PREFIX = "photo-sort-log-";
const LOG_NAME = /^photo-sort-log-.+\.json$/;
const HEAD_BYTES = 1024 * 1024; // EXIF is normally within the first few KB
const MAX_FULL_BYTES = 50 * 1024 * 1024; // server's default per-file limit
const BATCH = 20;

const $ = (id) => document.getElementById(id);
const ui = {
  unsupported: $("fs-unsupported"),
  start: $("fs-start"),
  choose: $("fs-choose"),
  status: $("fs-status"),
  progress: $("fs-progress"),
  folderName: $("fs-folder"),
  undoOffer: $("fs-undo-offer"),
  plan: $("fs-plan"),
  summary: $("fs-summary"),
  folders: $("fs-folders"),
  rows: $("fs-rows"),
  move: $("fs-move"),
  cancel: $("fs-cancel"),
  result: $("fs-result"),
};

const tz = browserTimeZone();
let root = null; // FileSystemDirectoryHandle
let plan = []; // [{name, file, result, target}]
let objectUrls = [];
let busy = false;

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

const setBusy = (value) => {
  busy = value;
  ui.choose.disabled = value;
  ui.move.disabled = value || plan.length === 0;
  ui.cancel.disabled = value;
  ui.undoOffer.querySelectorAll("button").forEach((b) => { b.disabled = value; });
};

const notice = (kind, ...children) => el("div", { class: `notice ${kind}` }, ...children);

const isNotFound = (err) => err && (err.name === "NotFoundError" || err.name === "TypeMismatchError");

async function entryExists(dir, name) {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch (err) {
    if (err && err.name === "TypeMismatchError") return true; // a folder has that name
    if (isNotFound(err)) return false;
    throw err;
  }
}

async function dirExists(dir, name) {
  try { await dir.getDirectoryHandle(name); return true; } catch (err) {
    if (isNotFound(err)) return false;
    throw err;
  }
}

// Walk (and optionally create) a "2023/07" path. Records created paths in `created`.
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

// "IMG_1.jpg" -> "IMG_1 (1).jpg", "IMG_1 (2).jpg", ... until the name is free.
async function freeName(dir, name, reserved) {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  let candidate = name;
  for (let i = 1; reserved.has(candidate) || (await entryExists(dir, candidate)); i++) {
    candidate = `${stem} (${i})${ext}`;
  }
  reserved.add(candidate);
  return candidate;
}

async function copyThenRemove(srcDir, name, dstDir, newName) {
  const handle = await srcDir.getFileHandle(name);
  const file = await handle.getFile();
  const dst = await dstDir.getFileHandle(newName, { create: true });
  try {
    const writable = await dst.createWritable();
    await file.stream().pipeTo(writable); // closes the writable on success
    const copied = await dst.getFile();
    if (copied.size !== file.size) throw new Error("copy is incomplete");
  } catch (err) {
    await dstDir.removeEntry(newName).catch(() => {});
    throw err;
  }
  await srcDir.removeEntry(name);
}

// Move srcDir/name to dstDir/newName. dstDir/newName must not exist.
async function moveFile(srcDir, name, dstDir, newName) {
  const handle = await srcDir.getFileHandle(name);
  if (typeof handle.move === "function") {
    try {
      await handle.move(dstDir, newName);
      return;
    } catch (err) {
      const srcThere = await entryExists(srcDir, name);
      const dstThere = await entryExists(dstDir, newName);
      if (!srcThere && dstThere) return; // it moved despite the error
      if (!srcThere || dstThere) throw err; // unclear state: touch nothing more
      // Native move isn't available for this folder: fall back to copying.
    }
  }
  await copyThenRemove(srcDir, name, dstDir, newName);
}

// Remove folders a sort created, if they're empty (deepest first).
async function removeEmptyDirs(paths) {
  for (const path of [...paths].sort((a, b) => b.length - a.length)) {
    const slash = path.lastIndexOf("/");
    try {
      const parent = await getDir(root, slash < 0 ? "" : path.slice(0, slash));
      await parent.removeEntry(path.slice(slash + 1)); // fails if not empty: fine
    } catch { /* keep it */ }
  }
}

const verb = (n, one, many) => (n === 1 ? one : many);

const logStamp = () => new Date().toISOString().replace(/\..+$/, "").replace(/:/g, "-");

async function writeJson(dir, name, data) {
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  await writable.write(JSON.stringify(data, null, 2));
  await writable.close();
}

async function readJson(dir, name) {
  const file = await (await dir.getFileHandle(name)).getFile();
  return JSON.parse(await file.text());
}

// ---------------------------------------------------------------- reading dates

async function readDates(files) {
  const results = new Array(files.length);
  let done = 0;
  setProgress(0, files.length);
  for (let start = 0; start < files.length; start += BATCH) {
    const batch = files.slice(start, start + BATCH);
    const body = await postPreview(batch.map((f) => ({
      blob: f.size > HEAD_BYTES ? f.slice(0, HEAD_BYTES) : f, name: f.name, lastModified: f.lastModified,
    })), tz);
    body.images.forEach((img, i) => { results[start + i] = img; });
    done += batch.length;
    setStatus(`Reading dates: ${done} of ${files.length}`);
    setProgress(done, files.length);
  }
  // The first megabyte had no EXIF date: some formats keep it further in.
  const retry = files.map((f, i) => i).filter((i) =>
    !results[i].has_exif_date && files[i].size > HEAD_BYTES && files[i].size <= MAX_FULL_BYTES);
  for (const [n, i] of retry.entries()) {
    setStatus(`Looking deeper in ${files[i].name} (${n + 1} of ${retry.length})`);
    try {
      const body = await postPreview([{ blob: files[i], name: files[i].name, lastModified: files[i].lastModified }], tz);
      if (!body.images[0].error) results[i] = body.images[0];
    } catch { /* keep the first result */ }
  }
  return results;
}

// ---------------------------------------------------------------- plan

const targetOf = (result) => result.folder || UNSORTED;

function renderPlan() {
  objectUrls.forEach(URL.revokeObjectURL);
  objectUrls = [];
  ui.rows.replaceChildren();
  const counts = {};
  for (const item of plan) {
    counts[item.target] = (counts[item.target] || 0) + 1;
    const nameCell = el("td", {}, el("div", { class: "name" }, item.name));
    nameCell.append(evidenceDetails(item.result) || "");
    ui.rows.append(el("tr", {},
      el("td", { class: "thumb" }, thumbnail(item.file, objectUrls)),
      nameCell,
      takenCell(item.result),
      el("td", { class: "mono" }, `${item.target}/`),
      el("td", {}, item.result.source || "No date found"),
      el("td", {}, confidencePill(item.result)),
    ));
  }
  folderChips(ui.folders, counts);

  const low = plan.filter((p) => p.result.confidence === "low").length;
  const unsorted = counts[UNSORTED] || 0;
  const folderCount = Object.keys(counts).length;
  const lines = [el("p", {}, el("strong", {},
    `${plural(plan.length, "photo")} will move into ${plural(folderCount, "folder")} inside “${root.name}”.`))];
  if (low) lines.push(el("p", {}, `${plural(low, "photo")} only ${verb(low, "has", "have")} the file's modified time as a date, `
    + "which is often when the file was copied rather than taken. Check those before moving."));
  if (unsorted) lines.push(el("p", {}, `${plural(unsorted, "photo")} ${verb(unsorted, "has", "have")} no date and will go to “${UNSORTED}”.`));
  lines.push(el("p", { class: "meta" }, "Files are moved, not copied. Existing files are never overwritten, "
    + "and you can undo the sort afterwards."));
  ui.summary.replaceChildren(notice(low ? "warn" : "", ...lines));
  ui.move.textContent = `Move ${plural(plan.length, "photo")}`;
  ui.plan.hidden = false;
}

function resetPlan() {
  plan = [];
  objectUrls.forEach(URL.revokeObjectURL);
  objectUrls = [];
  ui.rows.replaceChildren();
  ui.plan.hidden = true;
  ui.move.disabled = true;
}

// ---------------------------------------------------------------- undo

async function latestLog(dir) {
  const names = [];
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind === "file" && LOG_NAME.test(name)) names.push(name);
  }
  return names.sort().pop() || null;
}

async function offerUndo() {
  ui.undoOffer.replaceChildren();
  ui.undoOffer.hidden = true;
  const name = await latestLog(root);
  if (!name) return;
  let log;
  try { log = await readJson(root, name); } catch { return; }
  if (!Array.isArray(log.moves) || !log.moves.length) return;
  const when = log.created_at ? new Date(log.created_at).toLocaleString() : name;
  const btn = el("button", { class: "secondary", type: "button" }, "Undo that sort");
  btn.addEventListener("click", () => undo(name));
  ui.undoOffer.append(notice("",
    el("p", {}, `This folder was sorted on ${when} (${plural(log.moves.length, "photo")}). `
      + "You can move those photos back to where they were."),
    btn));
  ui.undoOffer.hidden = false;
}

async function undo(logName) {
  if (busy) return;
  const log = await readJson(root, logName);
  if (!confirm(`Move ${plural(log.moves.length, "photo")} back to the top of “${root.name}”?`)) return;
  setBusy(true);
  resetPlan();
  ui.result.replaceChildren();
  const failed = [];
  let restored = 0;
  let missing = 0;
  const moves = [...log.moves].reverse();
  setProgress(0, moves.length);
  for (const [i, m] of moves.entries()) {
    try {
      const slash = m.to.lastIndexOf("/");
      const srcDir = await getDir(root, m.to.slice(0, slash));
      const name = m.to.slice(slash + 1);
      if (!(await entryExists(srcDir, name))) { missing++; continue; }
      const back = await freeName(root, m.from, new Set());
      await moveFile(srcDir, name, root, back);
      restored++;
    } catch (err) {
      if (isNotFound(err)) { missing++; continue; }
      failed.push({ ...m, error: err.message || String(err) });
    } finally {
      setStatus(`Moving back: ${i + 1} of ${moves.length}`);
      setProgress(i + 1, moves.length);
    }
  }
  await removeEmptyDirs(log.created_dirs || []);
  if (failed.length) {
    await writeJson(root, logName, { ...log, moves: failed.map(({ error, ...m }) => m) });
  } else {
    await root.removeEntry(logName).catch(() => {});
  }
  setProgress(null);
  setStatus("");
  const lines = [el("p", {}, el("strong", {}, `Moved ${plural(restored, "photo")} back.`))];
  if (missing) lines.push(el("p", {}, `${plural(missing, "photo")} ${verb(missing, "wasn't", "weren't")} where the sort put ${verb(missing, "it", "them")} `
    + `(moved or deleted since), so ${verb(missing, "it was", "they were")} left alone.`));
  if (failed.length) {
    lines.push(el("p", {}, `${plural(failed.length, "photo")} couldn't be moved back. `
      + `${verb(failed.length, "It's", "They're")} still in the log, so you can try Undo again.`));
    lines.push(el("ul", {}, ...failed.slice(0, 20).map((f) => el("li", {}, `${f.to}: ${f.error}`))));
  }
  ui.result.replaceChildren(notice(failed.length ? "error" : "ok", ...lines));
  setBusy(false);
  await offerUndo();
}

// ---------------------------------------------------------------- move

async function applyPlan() {
  if (busy || !plan.length) return;
  if (!confirm(`Move ${plural(plan.length, "photo")} into year/month folders inside “${root.name}”?`)) return;
  setBusy(true);
  ui.result.replaceChildren();

  // 1. Create the folders and choose a free name for each photo.
  const created = [];
  const dirs = new Map();
  const reservedByDir = new Map();
  const moves = [];
  try {
    for (const item of plan) {
      if (!dirs.has(item.target)) {
        dirs.set(item.target, await getDir(root, item.target, { create: true, created }));
        reservedByDir.set(item.target, new Set());
      }
      const newName = await freeName(dirs.get(item.target), item.name, reservedByDir.get(item.target));
      moves.push({ item, from: item.name, to: `${item.target}/${newName}`, newName });
    }
  } catch (err) {
    setStatus(`Couldn't prepare the folders: ${err.message || err}`, true);
    setBusy(false);
    return;
  }

  // 2. Write the undo log before touching any photo.
  const logName = `${LOG_PREFIX}${logStamp()}.json`;
  const log = {
    version: 1,
    created_at: new Date().toISOString(),
    time_zone: tz,
    created_dirs: created,
    moves: moves.map(({ from, to }) => ({ from, to })),
  };
  try {
    await writeJson(root, logName, log);
  } catch (err) {
    await removeEmptyDirs(created);
    setStatus(`Couldn't write the undo log, so nothing was moved: ${err.message || err}`, true);
    setBusy(false);
    return;
  }

  // 3. Move.
  const done = [];
  const failed = [];
  setProgress(0, moves.length);
  for (const [i, m] of moves.entries()) {
    try {
      await moveFile(root, m.from, dirs.get(m.item.target), m.newName);
      done.push({ from: m.from, to: m.to });
    } catch (err) {
      failed.push({ name: m.from, error: err.message || String(err) });
    }
    setStatus(`Moving: ${i + 1} of ${moves.length}`);
    setProgress(i + 1, moves.length);
  }

  // 4. Keep only what actually moved in the log.
  try {
    if (done.length) await writeJson(root, logName, { ...log, moves: done });
    else await root.removeEntry(logName);
  } catch { /* the full plan stays in the log; undo skips what isn't there */ }

  setProgress(null);
  setStatus("");
  resetPlan();
  const renamed = moves.filter((m) => m.newName !== m.from && done.some((d) => d.to === m.to)).length;
  const lines = [el("p", {}, el("strong", {}, `Moved ${plural(done.length, "photo")}.`))];
  if (renamed) lines.push(el("p", {}, `${plural(renamed, "photo")} got a number added to ${verb(renamed, "its", "their")} name, `
    + "because a file with the same name was already in the folder."));
  if (failed.length) {
    lines.push(el("p", {}, `${plural(failed.length, "photo")} couldn't be moved and ${verb(failed.length, "is", "are")} still where ${verb(failed.length, "it was", "they were")}:`));
    lines.push(el("ul", {}, ...failed.slice(0, 20).map((f) => el("li", {}, `${f.name}: ${f.error}`))));
  }
  if (done.length) lines.push(el("p", { class: "meta" }, `A log of the moves was saved as ${logName} in the folder.`));
  ui.result.replaceChildren(notice(failed.length ? "error" : "ok", ...lines));
  setBusy(false);
  await offerUndo();
}

// ---------------------------------------------------------------- choose a folder

async function chooseFolder() {
  if (busy) return;
  let picked;
  try {
    picked = await window.showDirectoryPicker({ id: "photo-sort", mode: "readwrite" });
  } catch (err) {
    if (err && err.name === "AbortError") return;
    setStatus(err.message || String(err), true);
    return;
  }
  root = picked;
  resetPlan();
  ui.result.replaceChildren();
  ui.folderName.textContent = root.name;
  setBusy(true);
  try {
    const files = [];
    for await (const [name, handle] of root.entries()) {
      if (handle.kind === "file" && IMAGE_EXT.test(name)) files.push(await handle.getFile());
    }
    files.sort((a, b) => a.name.localeCompare(b.name));
    await offerUndo();
    if (!files.length) {
      setStatus("No photos at the top of this folder. Photos already in subfolders are left alone.");
      return;
    }
    const results = await readDates(files);
    plan = files.map((file, i) => ({ name: file.name, file, result: results[i], target: targetOf(results[i]) }));
    renderPlan();
    setStatus("");
  } catch (err) {
    setStatus(err.message || String(err), true);
  } finally {
    setProgress(null);
    setBusy(false);
  }
}

// ---------------------------------------------------------------- wire up

if (!("showDirectoryPicker" in window)) {
  ui.unsupported.hidden = false;
  ui.start.hidden = true;
} else {
  ui.choose.addEventListener("click", chooseFolder);
  ui.move.addEventListener("click", applyPlan);
  ui.cancel.addEventListener("click", () => { resetPlan(); setStatus(""); });
}
