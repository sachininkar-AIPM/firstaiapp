// Helpers shared by the preview and folder-sort pages.

export const UNSORTED = "Unsorted";

export const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "";

export const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v; else node.setAttribute(k, v);
  }
  for (const c of children) if (c != null) node.append(c);
  return node;
};

export const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// Show the wall-clock time as recorded, with its UTC offset.
export const formatTaken = (iso) => {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d+)?(.*)$/.exec(iso || "");
  if (!m) return iso || "-";
  const off = m[3] === "Z" ? "+00:00" : m[3];
  return `${m[1]} ${m[2]}${off ? ` (UTC${off})` : ""}`;
};

const PREVIEWABLE = /^image\/(jpeg|png|gif|webp|avif|bmp)$/;

export const thumbnail = (file, urls) => {
  if (file && PREVIEWABLE.test(file.type)) {
    const url = URL.createObjectURL(file);
    urls.push(url);
    const img = el("img", { src: url, alt: "", loading: "lazy" });
    img.addEventListener("error", () => img.replaceWith(el("div", { class: "noimg" }, "no preview")), { once: true });
    return img;
  }
  return el("div", { class: "noimg" }, "no preview");
};

export const evidenceDetails = (img) => {
  if (!img.evidence || !img.evidence.length) return null;
  const list = el("ul");
  img.evidence.forEach((e) => list.append(el("li", {},
    `${e.source}: `,
    el("span", { class: "mono" }, e.local_time.replace("T", " ") + (e.utc_offset ? ` ${e.utc_offset}` : "")),
    ` (${e.detail})`)));
  return el("details", {}, el("summary", {}, `All dates found (${img.evidence.length})`), list);
};

export const takenCell = (img) => {
  const cell = el("td", { class: "mono" }, img.taken_at ? formatTaken(img.taken_at) : "-");
  if (img.zone_assumed) cell.append(el("div", { class: "flag" }, "time zone assumed"));
  if (img.has_conflict) cell.append(el("div", { class: "flag" }, "other dates disagree"));
  return cell;
};

export const confidencePill = (img) => {
  const conf = img.confidence || "none";
  return el("span", { class: `pill ${conf}` }, conf);
};

export const folderChips = (container, counts) => {
  container.replaceChildren();
  const entries = Object.entries(counts).sort(([a], [b]) =>
    a === UNSORTED ? 1 : b === UNSORTED ? -1 : a.localeCompare(b));
  entries.forEach(([folder, n]) =>
    container.append(el("div", { class: "folder" }, folder, el("b", {}, String(n)))));
  if (!entries.length) container.append(el("span", { class: "empty" }, "No folders"));
};

// POST files (or slices of them) to the preview API. items: [{blob, name, lastModified}]
export async function postPreview(items, timeZone) {
  const form = new FormData();
  items.forEach(({ blob, name, lastModified }) => {
    form.append("files", blob, name);
    form.append("last_modified", String(lastModified || 0));
  });
  if (timeZone) form.append("timezone", timeZone);
  const res = await fetch("/api/preview", { method: "POST", body: form });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = body && typeof body.detail === "string" ? body.detail : `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return body;
}
