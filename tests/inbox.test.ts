import { before, test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { groupSorted, parseNote, type Sorted } from "../src/lib/inbox/plan";
import { makeCopies, purgeInbox, receivePhoto, saveItem } from "../src/lib/inbox/store";
import { coversAll, readSorted } from "../src/lib/ai/sort-photos";

const p = (newItem = false): Sorted => ({ kind: "product", newItem, text: "" });
const note = (text: string): Sorted => ({ kind: "note", newItem: false, text });
const other: Sorted = { kind: "other", newItem: false, text: "" };
const none = { weight_oz: null, length_in: null, width_in: null, height_in: null };
const pkg = (weight_oz: number | null, l: number | null, w: number | null, h: number | null) => ({ weight_oz, length_in: l, width_in: w, height_in: h });

test("reads her card format, and leaves anything unclear blank", () => {
  assert.deepEqual(parseNote("1 lb 4 oz | 12x10x4"), pkg(20, 12, 10, 4));
  assert.deepEqual(parseNote("2 LB 8 OZ\n14 × 10 × 6"), pkg(40, 14, 10, 6));
  assert.deepEqual(parseNote("12.5oz 9x6.5x2"), pkg(12.5, 9, 6.5, 2));
  assert.equal(parseNote("1 lb ? oz 12x1?x4").length_in, null);
  // An unreadable digit in the weight must not become a smaller weight
  for (const t of ["1 lb ? oz", "1? lb 4 oz", "?1 lb", "1 lb 4? oz"]) assert.equal(parseNote(t).weight_oz, null, t);
  assert.equal(parseNote("1 lb 2 lb 12x10x4").weight_oz, null);
  assert.deepEqual(parseNote("hello"), none);
});

test("a card closes its item; personal pictures are left out; a missing card still splits", () => {
  const r = groupSorted([p(true), p(), other, note("1 lb | 5x5x5"), p(), note("2 lb | 6x6x6"), p(true), p(true)]);
  assert.deepEqual(r.groups.map((g) => g.products), [[0, 1], [4], [6], [7]]);
  assert.deepEqual(r.groups.map((g) => g.pkg.weight_oz), [16, 32, null, null]);
  assert.deepEqual(r.ignored, [2]);
});

test("cards first works too; two cards that disagree leave it blank", () => {
  const first = groupSorted([note("1 lb"), p(), p(), note("2 lb"), p()]);
  assert.deepEqual(first.groups.map((g) => [g.products, g.pkg.weight_oz]), [[[1, 2], 16], [[4], 32]]);
  assert.equal(groupSorted([p(), note("1 lb"), note("2 lb")]).groups[0].pkg.weight_oz, null);
});

test("an answer that skips or repeats a photo is refused; odd answers are left out", () => {
  const a = (...ns: number[]) => ({ photos: ns.map((n) => ({ n, kind: "product" })) });
  assert.equal(coversAll(a(1, 2, 3), 3), true);
  for (const bad of [a(1, 2), a(1, 2, 2), a(1, 2, 4), a(0, 1, 2), null]) assert.equal(coversAll(bad, 3), false);
  assert.deepEqual(readSorted({ photos: [{ n: 1, kind: "junk" }] }, 1).map((x) => x.kind), ["other"]);
});

let jpeg: Buffer;
before(async () => {
  jpeg = await sharp({ create: { width: 2400, height: 1800, channels: 3, background: "#a33" } }).jpeg().toBuffer();
});

type Row = Record<string, unknown>;
/** A tiny in-memory stand-in for the database and photo storage. */
function fake(opts: { badUpload?: boolean } = {}) {
  const tables: Record<string, Row[]> = { inbox_photos: [] };
  const files = new Map<string, Buffer>();
  const rpcs: Row[] = [];
  const db = {
    storage: {
      from: () => ({
        upload: async (k: string, b: Buffer) => (files.set(k, opts.badUpload ? b.subarray(0, 9) : b), { error: null }),
        download: async (k: string) => (files.has(k) ? { data: new Blob([new Uint8Array(files.get(k)!)]), error: null } : { data: null, error: { message: "missing" } }),
        remove: async (ks: string[]) => (ks.forEach((k) => files.delete(k)), { error: null }),
      }),
    },
    rpc: async (name: string, args: Row) => (rpcs.push({ name, ...args }), { error: null }),
    from: (t: string) => {
      const tests: ((r: Row) => boolean)[] = [];
      let del = false;
      let patch: Row | null = null;
      const hit = () => tables[t].filter((r) => tests.every((f) => f(r)));
      const q = {
        select: () => q,
        limit: () => q,
        delete: () => ((del = true), q),
        update: (v: Row) => ((patch = v), q),
        eq: (c: string, v: unknown) => (tests.push((r) => r[c] === v), q),
        in: (c: string, v: unknown[]) => (tests.push((r) => v.includes(r[c])), q),
        lt: (c: string, v: string) => (tests.push((r) => String(r[c]) < v), q),
        maybeSingle: async () => ({ data: hit()[0] ?? null, error: null }),
        insert: async (r: Row) => {
          if (tables[t].some((x) => x.sha256 === r.sha256 && x.workspace_id === r.workspace_id)) return { error: { code: "23505", message: "dup" } };
          tables[t].push({ status: "waiting", ...r });
          return { error: null };
        },
        then: (ok: (v: unknown) => void) => {
          const data = hit();
          if (del) tables[t] = tables[t].filter((r) => !data.includes(r));
          if (patch) data.forEach((r) => Object.assign(r, patch));
          ok({ data, count: data.length, error: null });
        },
      };
      return q;
    },
  };
  return { db: db as never, tables, files, rpcs };
}

test("a photo is stored once, even when the phone sends it twice, one after another or at the same time", async () => {
  const f = fake();
  assert.deepEqual(await receivePhoto(f.db, "ws", jpeg), { duplicate: false, used: false });
  assert.deepEqual(await receivePhoto(f.db, "ws", jpeg), { duplicate: true, used: false });
  assert.equal(f.tables.inbox_photos.length, 1);
  f.tables.inbox_photos[0].status = "used";
  assert.deepEqual(await receivePhoto(f.db, "ws", jpeg), { duplicate: true, used: true });
  f.tables.inbox_photos[0].status = "removed";
  await receivePhoto(f.db, "ws", jpeg);
  assert.equal(f.tables.inbox_photos[0].status, "waiting", "adding a removed photo again brings it back");
  const g = fake();
  await Promise.all([receivePhoto(g.db, "ws", jpeg), receivePhoto(g.db, "ws", jpeg)]);
  assert.equal(g.tables.inbox_photos.length, 1);
  assert.equal(g.files.size, 2, "one photo and its preview");
});

test("cut-off, unreadable, oversized or badly stored photos are refused, so the phone knows", async () => {
  const f = fake();
  await assert.rejects(makeCopies(jpeg.subarray(0, jpeg.length / 2)));
  await assert.rejects(receivePhoto(f.db, "ws", Buffer.from("not a photo")), /can read/);
  await assert.rejects(receivePhoto(f.db, "ws", Buffer.alloc(5_000_000)), /too big/);
  await assert.rejects(receivePhoto(f.db, "ws", Buffer.alloc(0)), /No photo/);
  const bad = fake({ badUpload: true });
  await assert.rejects(receivePhoto(bad.db, "ws", jpeg), /didn't match/);
  assert.equal(f.tables.inbox_photos.length + bad.tables.inbox_photos.length, 0);
});

test("an item is made from copies; if one photo can't be read, nothing is saved", async () => {
  const f = fake();
  await receivePhoto(f.db, "ws", jpeg);
  const row = f.tables.inbox_photos[0] as { id: string; storage_path: string; thumb_path: string };
  const d = { source_id: null, date_sourced: "2026-12-02", storage_location: null, cost: null, condition: null, condition_grade: null };
  await saveItem(f.db, "ws", "item", [row], [], d, none);
  assert.equal(f.rpcs.length, 1);
  assert.ok(f.files.has(row.storage_path) && f.files.has(`ws/item/${row.id}.jpg`));
  await assert.rejects(saveItem(f.db, "ws", "item2", [row, { id: "x", storage_path: "gone", thumb_path: "gone" }], [], d, none));
  assert.equal(f.rpcs.length, 1);
});

test("clean-up never touches waiting photos, or anything from the last 30 days", async () => {
  const f = fake();
  const now = Date.parse("2026-12-31T00:00:00Z");
  const add = (id: string, status: string, changed_at: string) => {
    f.tables.inbox_photos.push({ id, status, changed_at, storage_path: id, thumb_path: `${id}t` });
    f.files.set(id, jpeg);
  };
  add("old-waiting", "waiting", "2026-01-01T00:00:00Z");
  add("old-used", "used", "2026-11-01T00:00:00Z");
  add("new-removed", "removed", "2026-12-20T00:00:00Z");
  assert.equal(await purgeInbox(f.db, now), 1);
  assert.deepEqual([...f.files.keys()], ["old-waiting", "new-removed"]);
});
