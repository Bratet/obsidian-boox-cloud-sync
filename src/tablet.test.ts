import { describe, expect, it, vi } from "vitest";
import { DEFAULT_LAYOUT, TabletSource, TabletUnavailableError, type TabletEntry, type TabletFiles } from "./tablet";

// Database bytes are JSON lists of document bodies; SQLite and Fleece decoding have their own tests.
vi.mock("./cblite", () => ({
  readCblDocs: (db: Uint8Array) => (JSON.parse(new TextDecoder().decode(db)) as Record<string, unknown>[])
    .map((body, i) => ({ id: `doc-${i}`, sequence: i, flags: 0, body })),
}));

const files = (list: (path: string) => Promise<TabletEntry[]>): TabletFiles => ({ list, read: () => Promise.reject(new Error("unexpected read")) });
const dir = (name: string): TabletEntry => ({ name, type: "directory", size: 0, mtime: 0 });

// A couch/ folder whose NOTE_TREE databases hold the given note bodies.
function tablet(databases: Record<string, Record<string, unknown>[] | "hidden">, root = "/storage/emulated/0/.ksync"): TabletFiles {
  const couch = `${root}/couch`;
  const db = /\/([^/]+)-NOTE_TREE\.cblite2(\/db\.sqlite3)?$/;
  return {
    list: path => {
      if (path === couch) return Promise.resolve(Object.keys(databases).map(uid => dir(`${uid}-NOTE_TREE.cblite2`)));
      const uid = db.exec(path)?.[1];
      return Promise.resolve(uid && databases[uid] !== "hidden" ? [{ name: "db.sqlite3", type: "file" as const, size: 0, mtime: 0 }] : []);
    },
    read: path => Promise.resolve(new TextEncoder().encode(JSON.stringify(databases[db.exec(path)![1]]))),
  };
}

// A device without BOOX notes must report TabletUnavailableError: background
// syncs stay silent on it, so an Android phone sharing the vault isn't nagged.
describe("tablet source on a device without BOOX notes", () => {
  it("reports a missing note store as unavailable", async () => {
    await expect(new TabletSource(files(() => Promise.resolve([]))).sources()).rejects.toBeInstanceOf(TabletUnavailableError);
  });
  it("reports an unreadable note store as unavailable", async () => {
    const denied = files(() => Promise.reject(new Error("Cannot read /storage/emulated/0/.ksync/couch: permission denied")));
    await expect(new TabletSource(denied).sources()).rejects.toThrow(TabletUnavailableError);
  });
  it("names the databases it found when none holds notes", async () => {
    const couch = files(path => Promise.resolve(path.endsWith("/couch") ? [dir("abc-READER_LIBRARY.cblite2")] : []));
    await expect(new TabletSource(couch).sources()).rejects.toThrow(/abc-READER_LIBRARY\.cblite2/);
  });
});

describe("tablet source picking the note database", () => {
  it("reads notes written while signed out of BOOX", async () => {
    const manifest = await new TabletSource(tablet({ share_user: [{ uniqueId: "n1", title: "Folder", type: 0, updatedAt: 5 }] })).sources();
    expect(manifest.account.uid).toBe("share_user");
    expect(manifest.folders?.map(f => f.title)).toEqual(["Folder"]);
  });
  it("prefers a signed-in account over newer signed-out notes", async () => {
    const source = tablet({ share_user: [{ uniqueId: "n1", updatedAt: 9 }], acct: [{ uniqueId: "n2", updatedAt: 1 }] });
    expect((await new TabletSource(source).sources()).account.uid).toBe("acct");
  });
  it("prefers the account edited last", async () => {
    const source = tablet({ old: [{ uniqueId: "n1", updatedAt: 1 }], current: [{ uniqueId: "n2", updatedAt: 2 }], empty: [] });
    expect((await new TabletSource(source).sources()).account.uid).toBe("current");
  });
  it("syncs an account that has no notes yet", async () => {
    expect((await new TabletSource(tablet({ acct: [] })).sources()).account.uid).toBe("acct");
  });
  it("reports databases it cannot read inside as a permission problem", async () => {
    const error = new TabletSource(tablet({ acct: "hidden" })).sources();
    await expect(error).rejects.toThrow(/All files access/);
    await expect(error).rejects.not.toBeInstanceOf(TabletUnavailableError);
  });
  it("reads from a BOOX data folder set in the settings", async () => {
    const source = tablet({ acct: [{ uniqueId: "n1", updatedAt: 1 }] }, "/storage/emulated/10/.ksync");
    await expect(new TabletSource(source).sources()).rejects.toBeInstanceOf(TabletUnavailableError);
    expect((await new TabletSource(source, undefined, undefined, { ...DEFAULT_LAYOUT, root: "/storage/emulated/10/.ksync" }).sources()).account.uid).toBe("acct");
  });
  // A device that names and places everything differently.
  it("reads databases and handwriting from the folders and names set in the settings", async () => {
    const layout = { root: "/sdcard/boox", databases: "/data/notes-db", notes: "notes.cblite2", calendar: "memos.cblite2", library: "books.cblite2", documents: "pages", points: "/sdcard/strokes" };
    const bodies: Record<string, unknown[]> = {
      "/data/notes-db/notes.cblite2/db.sqlite3": [{ uniqueId: "n1", title: "Plan", type: 1, updatedAt: 1 }],
      "/data/notes-db/memos.cblite2/db.sqlite3": [],
    };
    const listed: string[] = [];
    const files: TabletFiles = {
      list: path => {
        listed.push(path);
        if (path === "/data/notes-db") return Promise.resolve([dir("notes.cblite2"), dir("memos.cblite2")]);
        return Promise.resolve(`${path}/db.sqlite3` in bodies ? [{ name: "db.sqlite3", type: "file" as const, size: 0, mtime: 0 }] : []);
      },
      read: path => Promise.resolve(new TextEncoder().encode(JSON.stringify(bodies[path]))),
    };
    const manifest = await new TabletSource(files, undefined, undefined, layout).sources();
    expect(manifest.account.uid).toBe("device");
    expect(listed).toContain("/sdcard/boox/pages/n1/shape");
    expect(listed).toContain("/sdcard/strokes/n1");
    expect(listed).toContain("/data/notes-db/books.cblite2");
  });
  it("names the configured notes database when no database matches it", async () => {
    const couch = files(path => Promise.resolve(path.endsWith("/couch") ? [dir("abc-NOTE_TREE.cblite2")] : []));
    await expect(new TabletSource(couch, undefined, undefined, { ...DEFAULT_LAYOUT, notes: "{account}-NOTES.cblite2" }).sources()).rejects.toThrow(/"\{account\}-NOTES\.cblite2"/);
  });
});
