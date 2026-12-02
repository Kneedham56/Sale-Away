import "server-only";
import { createHash, randomUUID } from "node:crypto";
import sharp from "sharp";
import type { SupabaseClient } from "@supabase/supabase-js";
import { PHOTO_BUCKET } from "@/lib/photos";
import { BATCH_TITLE } from "@/lib/queue";
import { FormError } from "@/lib/form";
import type { Package } from "./plan";

export const MAX_UPLOAD = 4_400_000; // Vercel refuses bodies over 4.5 MB
export const MAX_WAITING = 600;
export const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

export class UploadError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

/** Full photo + preview. Throws on a cut-off or unreadable file, so a bad upload is never counted as received. */
export async function makeCopies(original: Buffer): Promise<{ full: Buffer; thumb: Buffer }> {
  const size = (edge: number, quality: number) =>
    sharp(original, { failOn: "truncated", limitInputPixels: 60_000_000 })
      .rotate()
      .resize(edge, edge, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality })
      .toBuffer();
  const [full, thumb] = await Promise.all([size(1600, 85), size(640, 75)]);
  return { full, thumb };
}

/** Uploads, then reads it back byte for byte. */
async function store(db: SupabaseClient, path: string, body: Buffer): Promise<void> {
  const up = await db.storage.from(PHOTO_BUCKET).upload(path, body, { contentType: "image/jpeg", upsert: true });
  if (up.error) throw new Error(`Couldn't save a photo: ${up.error.message}`);
  const back = await db.storage.from(PHOTO_BUCKET).download(path);
  if (back.error || !back.data || !Buffer.from(await back.data.arrayBuffer()).equals(body)) throw new Error("A saved photo didn't match.");
}

/** One photo from the app. Sending it again is fine: it's kept once, and one she had removed comes back. */
export async function receivePhoto(db: SupabaseClient, ws: string, body: Buffer): Promise<{ duplicate: boolean; used: boolean }> {
  if (!body.length) throw new UploadError("No photo arrived.", 400);
  if (body.length > MAX_UPLOAD) throw new UploadError("That photo is too big.", 413);
  const hash = sha256(body);
  const seen = await db.from("inbox_photos").select("id, status").eq("workspace_id", ws).eq("sha256", hash).maybeSingle();
  if (seen.error) throw new Error(seen.error.message);
  if (seen.data) {
    if (seen.data.status === "removed") {
      const back = await db.from("inbox_photos").update({ status: "waiting", changed_at: new Date().toISOString() }).eq("id", seen.data.id).eq("status", "removed");
      if (back.error) throw new Error(back.error.message);
    }
    return { duplicate: true, used: seen.data.status === "used" };
  }
  const { count, error: ce } = await db.from("inbox_photos").select("id", { count: "exact", head: true }).eq("workspace_id", ws).eq("status", "waiting");
  if (ce) throw new Error(ce.message);
  if ((count ?? 0) >= MAX_WAITING) throw new UploadError("The inbox is full. Sort the waiting photos first.", 429);
  const copies = await makeCopies(body).catch(() => {
    throw new UploadError("That isn't a photo Sale Away can read.", 415);
  });
  const id = randomUUID();
  const base = `${ws}/inbox/${id}`;
  await store(db, `${base}.jpg`, copies.full);
  await store(db, `${base}_thumb.jpg`, copies.thumb);
  const ins = await db.from("inbox_photos").insert({ id, workspace_id: ws, sha256: hash, storage_path: `${base}.jpg`, thumb_path: `${base}_thumb.jpg` });
  if (ins.error?.code === "23505") {
    await db.storage.from(PHOTO_BUCKET).remove([`${base}.jpg`, `${base}_thumb.jpg`]); // two sends at once: the other won
    return { duplicate: true, used: false };
  }
  if (ins.error) throw new Error(ins.error.message);
  return { duplicate: false, used: false };
}

export type InboxRow = { id: string; storage_path: string; thumb_path: string };
export type ItemDefaults = {
  source_id: string | null;
  date_sourced: string;
  storage_location: string | null;
  cost: number | null;
  condition: string | null;
  condition_grade: string | null;
};

/** Makes one item from inbox photos, using copies: deleting the item later can't take the inbox originals with it. */
export async function saveItem(db: SupabaseClient, ws: string, itemId: string, products: InboxRow[], noteIds: string[], d: ItemDefaults, pkg: Package) {
  const photos: { inbox_id: string; storage_path: string; thumb_path: string }[] = [];
  const copy = async (from: string, to: string) => {
    const r = await db.storage.from(PHOTO_BUCKET).download(from);
    if (r.error || !r.data) throw new Error("A photo couldn't be read from the inbox.");
    await store(db, to, Buffer.from(await r.data.arrayBuffer()));
  };
  for (let i = 0; i < products.length; i += 4) {
    photos.push(
      ...(await Promise.all(
        products.slice(i, i + 4).map(async (p) => {
          const base = `${ws}/${itemId}/${p.id}`;
          await copy(p.storage_path, `${base}.jpg`);
          await copy(p.thumb_path, `${base}_thumb.jpg`);
          return { inbox_id: p.id, storage_path: `${base}.jpg`, thumb_path: `${base}_thumb.jpg` };
        })
      ))
    );
  }
  const { error } = await db.rpc("inbox_save_item", { ws, item: { id: itemId, title: BATCH_TITLE, ...d, ...pkg }, photos, note_ids: noteIds });
  if (error) throw new FormError(/already used/.test(error.message) ? error.message : `Couldn't save this item: ${error.message}`);
}

/** Deletes inbox originals 30 days after they were used or removed. Waiting photos are never touched. */
export async function purgeInbox(db: SupabaseClient, now = Date.now()): Promise<number> {
  const cutoff = new Date(now - 30 * 86400_000).toISOString();
  const { data, error } = await db
    .from("inbox_photos")
    .select("id, storage_path, thumb_path")
    .in("status", ["used", "removed"])
    .lt("changed_at", cutoff)
    .limit(200);
  if (error) throw new Error(error.message);
  if (!data?.length) return 0;
  // Row first, and only if it's still old: one she just put back must keep its file
  const gone = await db
    .from("inbox_photos")
    .delete()
    .in("id", data.map((r) => r.id))
    .in("status", ["used", "removed"])
    .lt("changed_at", cutoff)
    .select("storage_path, thumb_path");
  if (gone.error) throw new Error(gone.error.message);
  const paths = (gone.data ?? []).flatMap((r) => [r.storage_path, r.thumb_path]);
  if (paths.length) await db.storage.from(PHOTO_BUCKET).remove(paths);
  return gone.data?.length ?? 0;
}
