import { describe, expect, it, vi } from "vitest";
import { TabletSource, TabletUnavailableError, type TabletEntry, type TabletFiles } from "./tablet";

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
    expect((await new TabletSource(source, undefined, undefined, "/storage/emulated/10/.ksync").sources()).account.uid).toBe("acct");
  });
});
