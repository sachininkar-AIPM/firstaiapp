// "Preview photos" tab: upload photos and show where each would be filed.
import {
  browserTimeZone, confidencePill, el, evidenceDetails, folderChips, plural, postPreview,
  takenCell, thumbnail, UNSORTED,
} from "./common.js";

const drop = document.getElementById("drop");
const picker = document.getElementById("picker");
const runBtn = document.getElementById("run");
const clearBtn = document.getElementById("clear");
const status = document.getElementById("status");
const rows = document.getElementById("rows");
const foldersEl = document.getElementById("folders");
const tz = browserTimeZone();

let files = [];
let objectUrls = [];

const setStatus = (text, isError = false) => {
  status.textContent = text;
  status.classList.toggle("error", isError);
};

const setFiles = (list) => {
  files = Array.from(list).filter((f) => f.type.startsWith("image/") || /\.(heic|heif)$/i.test(f.name));
  runBtn.disabled = files.length === 0;
  clearBtn.disabled = files.length === 0;
  setStatus(files.length ? `${plural(files.length, "photo")} selected` : "");
};

const releaseUrls = () => { objectUrls.forEach(URL.revokeObjectURL); objectUrls = []; };

drop.addEventListener("click", () => picker.click());
drop.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); picker.click(); } });
picker.addEventListener("change", () => setFiles(picker.files));
["dragenter", "dragover"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
drop.addEventListener("drop", (e) => setFiles(e.dataTransfer.files));

clearBtn.addEventListener("click", () => {
  picker.value = "";
  setFiles([]);
  rows.replaceChildren();
  foldersEl.replaceChildren();
  document.getElementById("results-section").hidden = true;
  document.getElementById("folders-section").hidden = true;
  releaseUrls();
});

const render = (data) => {
  rows.replaceChildren();
  releaseUrls();
  data.images.forEach((img, i) => {
    const nameCell = el("td", {}, el("div", { class: "name" }, img.filename));
    if (img.error) nameCell.append(el("div", { class: "flag" }, img.error));
    nameCell.append(evidenceDetails(img) || "");
    rows.append(el("tr", {},
      el("td", { class: "thumb" }, thumbnail(files[i], objectUrls)),
      nameCell,
      takenCell(img),
      el("td", { class: "mono" }, img.folder || UNSORTED),
      el("td", {}, img.source || "No date found"),
      el("td", {}, confidencePill(img)),
    ));
  });
  const counts = { ...data.folders };
  const unsorted = data.images.filter((i) => !i.folder).length;
  if (unsorted) counts[UNSORTED] = unsorted;
  folderChips(foldersEl, counts);
  document.getElementById("results-section").hidden = false;
  document.getElementById("folders-section").hidden = false;
};

runBtn.addEventListener("click", async () => {
  if (!files.length) return;
  runBtn.disabled = true;
  setStatus(`Reading ${plural(files.length, "photo")}…`);
  try {
    const body = await postPreview(
      files.map((f) => ({ blob: f, name: f.name, lastModified: f.lastModified })), tz);
    render(body);
    const dated = body.images.filter((i) => i.folder).length;
    setStatus(`${dated} of ${body.images.length} photos have a date.`);
  } catch (err) {
    setStatus(err.message || "Something went wrong", true);
  } finally {
    runBtn.disabled = files.length === 0;
  }
});
