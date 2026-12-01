import { readCblDocs } from "./cblite";
import { SqliteReader } from "./sqlite";
import { DEFAULT_LAYOUT, TabletSource, isAccountId, resolveTabletPath, type TabletEntry, type TabletFiles, type TabletLayout } from "./tablet";

// Databases larger than this are listed but not opened.
const MAX_READ = 64 * 1024 * 1024;

// A report of what Obsidian can see of the BOOX apps' files, for bug reports
// from firmware we haven't tested. It holds file and table names, sizes,
// document counts and field names only: no note content, and account IDs are
// replaced with account-1, account-2… in the same order sync logs use.
// One line per database, so a tablet with dozens of databases fits in one
// sync-history run (300 lines) without losing the header.
export async function tabletReport(files: TabletFiles, versions: { plugin: string; obsidian: string }, layout: TabletLayout = DEFAULT_LAYOUT): Promise<string> {
  const listing = async (path: string): Promise<TabletEntry[] | string> => {
    try { return await files.list(path); } catch (e) { return e instanceof Error ? e.message : String(e); }
  };
  const out = ["# BOOX tablet diagnostics", "", `- Plugin: ${versions.plugin}`, `- Obsidian: ${versions.obsidian}`, `- Created: ${new Date().toISOString()}`];
  const changed = (Object.keys(DEFAULT_LAYOUT) as (keyof TabletLayout)[]).filter(k => layout[k] !== DEFAULT_LAYOUT[k]);
  out.push(`- BOOX folders: ${changed.length ? changed.map(k => `${k} = ${layout[k]}`).join(", ") : "defaults"}`, "");
  const root = layout.root, couchDir = resolveTabletPath(root, layout.databases);
  out.push(`## ${root}`, "");
  const top = await listing(root);
  if (typeof top === "string") out.push(`Cannot list this folder: ${top}`);
  else if (!top.length) out.push("Empty, or hidden from Obsidian (check \"All files access\").");
  else out.push(top.map(e => e.type === "directory" ? `${e.name}/` : e.name).join(", "));

  out.push("", `## ${couchDir}`, "");
  const couch = await listing(couchDir);
  const ids = typeof couch === "string" ? [] : [...new Set(couch.map(e => /^(.+)-[A-Za-z_]+\.cblite2$/.exec(e.name)?.[1]).filter((u): u is string => !!u && isAccountId(u)))].sort();
  const scrub = (text: string) => ids.reduce((t, uid, i) => t.split(uid).join(`account-${i + 1}`), text);
  if (typeof couch === "string") out.push(`Cannot list this folder: ${couch}`);
  else if (!couch.length) out.push("Empty, or hidden from Obsidian (check \"All files access\").");
  else for (const db of [...couch].sort((a, b) => a.name.localeCompare(b.name))) {
    const name = scrub(db.name);
    if (db.type !== "directory") { out.push(`- ${name}: ${db.size} bytes, not a database`); continue; }
    const dir = `${couchDir}/${db.name}`;
    const inside = await listing(dir);
    if (typeof inside === "string") { out.push(`- ${name}: cannot list (${scrub(inside)})`); continue; }
    if (!inside.length) { out.push(`- ${name}: empty, or its files are hidden from Obsidian (check "All files access")`); continue; }
    const parts = [inside.map(e => e.type === "directory" ? `${e.name}/` : `${e.name} ${e.size} B`).join(", ")];
    const main = inside.find(e => e.name === "db.sqlite3"), wal = inside.find(e => e.name === "db.sqlite3-wal");
    if (!main) parts.push("no db.sqlite3 visible, cannot be read");
    else if (main.size + (wal?.size ?? 0) > MAX_READ) parts.push(`not opened: over ${MAX_READ / 1024 / 1024} MB`);
    else try {
      const bytes = await files.read(`${dir}/db.sqlite3`);
      const walBytes = wal ? await files.read(`${dir}/db.sqlite3-wal`) : undefined;
      parts.push(`tables ${[...new SqliteReader(bytes, walBytes).tables().keys()].join(", ")}`);
      const docs = readCblDocs(bytes, walBytes);
      const fields = new Map<string, number>();
      for (const d of docs) for (const key of Object.keys(d.body)) fields.set(key, (fields.get(key) ?? 0) + 1);
      parts.push(`${docs.length} live documents`);
      if (fields.size) parts.push(`fields ${[...fields].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([k, n]) => `${k} (${n})`).join(", ")}`);
    } catch (e) {
      parts.push(`cannot read (${scrub(e instanceof Error ? e.message : String(e))})`);
    }
    out.push(`- ${name}: ${parts.join("; ")}`);
  }

  out.push("", "## Sync result", "");
  try {
    const manifest = await new TabletSource(files, undefined, undefined, layout).sources();
    out.push(`Sync would read ${scrub(manifest.account.uid ?? "")}: ${manifest.notebooks.length} notebooks, ${manifest.memos.length} memos, ${manifest.highlights.length} highlights.`);
  } catch (e) {
    out.push(`Sync would fail: ${scrub(e instanceof Error ? e.message : String(e))}`);
  }
  return out.join("\n") + "\n";
}
