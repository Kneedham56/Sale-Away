"use server";

import { refresh } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireMember } from "@/lib/auth";
import { attempt, FormError, type ActionResult } from "@/lib/form";
import { todayIso } from "@/lib/dates";
import { PHOTO_BUCKET, signPaths } from "@/lib/photos";
import { saveItem } from "@/lib/inbox/store";
import { groupSorted, MAX_PHOTOS, type Package } from "@/lib/inbox/plan";
import { sortPhotos } from "@/lib/ai/sort-photos";
import type { BatchDefaults } from "./actions";

export type InboxPhoto = { id: string; url: string };
export type FoundGroup = { products: string[]; notes: string[]; pkg: Package; noteText: string | null };
export type Found = { photos: InboxPhoto[]; groups: FoundGroup[]; ignored: string[]; later: number };

const COLS = "id, storage_path, thumb_path, status, item_id, seq";

async function signed(rows: { id: string; thumb_path: string }[]): Promise<InboxPhoto[]> {
  const urls = await signPaths(createAdminClient(), rows.map((r) => r.thumb_path));
  return rows.map((r) => ({ id: r.id, url: urls.get(r.thumb_path) ?? "" }));
}

export async function inboxPhotos(): Promise<{ waiting: InboxPhoto[]; removed: InboxPhoto[] }> {
  const ws = (await requireMember()).workspace.id;
  const db = createAdminClient();
  const of = (status: string) => db.from("inbox_photos").select(COLS).eq("workspace_id", ws).eq("status", status);
  const [waiting, removed] = await Promise.all([
    of("waiting").order("seq").limit(600),
    of("removed").order("changed_at", { ascending: false }).limit(100),
  ]);
  return { waiting: await signed(waiting.data ?? []), removed: await signed(removed.data ?? []) };
}

async function setStatus(ids: string[], from: "waiting" | "removed", to: "waiting" | "removed") {
  const ws = (await requireMember()).workspace.id;
  const db = createAdminClient();
  for (let i = 0; i < ids.length; i += 100) {
    const { error } = await db
      .from("inbox_photos")
      .update({ status: to, changed_at: new Date().toISOString() })
      .eq("workspace_id", ws)
      .eq("status", from)
      .in("id", ids.slice(i, i + 100));
    if (error) throw new Error(error.message);
  }
  refresh();
}

export async function removeInboxPhotos(ids: string[]): Promise<ActionResult> {
  return attempt(() => setStatus(ids, "waiting", "removed"));
}
export async function setAside(ids: string[]): Promise<ActionResult> {
  return attempt(() => setStatus(ids, "waiting", "removed"));
}
export async function restoreInboxPhotos(ids: string[]): Promise<ActionResult> {
  return attempt(() => setStatus(ids, "removed", "waiting"));
}

/** Sorts the photos she was looking at. Changes nothing. `oneItem`: they're all the same thing. */
export async function sortInbox(ids: string[], oneItem: boolean): Promise<ActionResult<Found>> {
  return attempt(async () => {
    const ws = (await requireMember()).workspace.id;
    const db = createAdminClient();
    const { data, error } = await db.from("inbox_photos").select(COLS).eq("workspace_id", ws).eq("status", "waiting").order("seq").limit(600);
    if (error) throw new Error(error.message);
    const shown = new Set(ids);
    const all = (data ?? []).filter((r) => shown.has(r.id));
    const rows = all.slice(0, MAX_PHOTOS);
    if (!rows.length) throw new FormError("Those photos aren't waiting any more. Tap Check for more.");
    if (oneItem && all.length > 24) throw new FormError("eBay allows 24 photos per listing. Remove some first, or use Sort into items.");

    const jpegs: Buffer[] = [];
    for (let i = 0; i < rows.length; i += 10) {
      jpegs.push(
        ...(await Promise.all(
          rows.slice(i, i + 10).map(async (r) => {
            const f = await db.storage.from(PHOTO_BUCKET).download(r.thumb_path);
            if (f.error || !f.data) throw new Error("A photo couldn't be read. Try again.");
            return Buffer.from(await f.data.arrayBuffer());
          })
        ))
      );
    }
    const raw = await sortPhotos(await createClient(), jpegs);
    // All one item: her word beats the AI's on what belongs, but cards are still read and kept off the listing
    const sorted = oneItem ? raw.map((s) => ({ ...s, kind: s.kind === "note" ? ("note" as const) : ("product" as const), newItem: false })) : raw;
    let { groups, ignored } = groupSorted(sorted);
    if (oneItem && groups.length > 1) {
      const card = groups.find((g) => g.notes.length);
      groups = [
        {
          products: groups.flatMap((g) => g.products),
          notes: groups.flatMap((g) => g.notes),
          pkg: groups.filter((g) => g.notes.length).length === 1 ? card!.pkg : { weight_oz: null, length_in: null, width_in: null, height_in: null },
          noteText: groups.map((g) => g.noteText).filter(Boolean).join(" / ") || null,
        },
      ];
      ignored = [];
    }
    // More than fits in one press: the last item may be cut in half, so leave it for the next one
    const held = all.length > rows.length && groups.length > 1 ? groups.pop()! : null;
    const heldIds = new Set(held ? [...held.products, ...held.notes] : []);
    const id = (i: number) => rows[i].id;
    return {
      photos: await signed(rows.filter((_, i) => !heldIds.has(i))),
      groups: groups.map((g) => ({ ...g, products: g.products.map(id), notes: g.notes.map(id) })),
      ignored: ignored.map(id),
      later: all.length - rows.length + heldIds.size,
    };
  });
}

function cleanPackage(p: Package): Package {
  const n = (v: number | null, max: number) => (typeof v === "number" && v > 0 && v <= max ? Math.round(v * 100) / 100 : null);
  return { weight_oz: n(p.weight_oz, 2400), length_in: n(p.length_in, 108), width_in: n(p.width_in, 108), height_in: n(p.height_in, 108) };
}

/** Makes one item (all of it or none of it). Safe to repeat with the same item id. */
export async function importInboxItem(itemId: string, products: string[], notes: string[], pkg: Package, d: BatchDefaults): Promise<ActionResult> {
  return attempt(async () => {
    const ws = (await requireMember()).workspace.id;
    if (!/^[0-9a-f-]{36}$/i.test(itemId) || !products.length || products.length > MAX_PHOTOS) throw new FormError("No photos for this item.");
    if (new Set(products).size !== products.length || products.some((p) => notes.includes(p))) throw new FormError("A photo is in there twice.");
    const db = createAdminClient();
    const { data, error } = await db.from("inbox_photos").select(COLS).eq("workspace_id", ws).in("id", products);
    if (error) throw new Error(error.message);
    const byId = new Map((data ?? []).map((r) => [r.id, r]));
    if (byId.size !== products.length) throw new FormError("Some of these photos are gone. Tap Cancel and sort again.");
    // Same item, sent again after a lost connection: it's already done
    if (products.every((p) => byId.get(p)!.status === "used" && byId.get(p)!.item_id === itemId)) return;
    if (products.some((p) => byId.get(p)!.status !== "waiting")) throw new FormError("Some of these photos were already used or removed.");
    const supabase = await createClient();
    let date = await todayIso();
    if (d.sourceId) {
      const { data: src } = await supabase.from("sources").select("date").eq("id", d.sourceId).maybeSingle();
      if (!src) throw new FormError("That trip isn't in this business.");
      date = src.date ?? date;
    }
    if (d.cost !== null && !(d.cost >= 0)) throw new FormError("Cost each should be a number.");
    await saveItem(
      db, ws, itemId, products.map((p) => byId.get(p)!), notes,
      {
        source_id: d.sourceId, date_sourced: date, storage_location: d.storage, cost: d.cost,
        condition: d.condition, condition_grade: d.condition === "pre_owned" ? d.grade : null,
      },
      cleanPackage(pkg)
    );
    if (d.storage) {
      await supabase
        .from("storage_locations")
        .upsert({ name: d.storage, kind: /^\d+$/.test(d.storage) ? "bin" : "place" }, { onConflict: "workspace_id,name", ignoreDuplicates: true });
    }
  });
}
