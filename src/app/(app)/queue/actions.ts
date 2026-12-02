"use server";

import { refresh } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { requireMember } from "@/lib/auth";
import { attempt, FormError, type ActionResult } from "@/lib/form";
import { PHOTO_BUCKET } from "@/lib/photos";

export type BatchDefaults = {
  sourceId: string | null;
  storage: string | null;
  cost: number | null;
  condition: "new" | "pre_owned" | null;
  grade: "excellent" | "good" | "acceptable" | null;
};

/** Removes a batch item she doesn't want (e.g. photos grouped wrong). Only items still waiting in the queue. */
export async function discardBatchItem(id: string): Promise<ActionResult> {
  return attempt(async () => {
    await requireMember();
    const supabase = await createClient();
    const { data: item } = await supabase.from("items").select("status").eq("id", id).single();
    if (!item || !["intake", "unlisted"].includes(item.status)) throw new FormError("Only items still in the queue can be removed here.");
    const { data: photos } = await supabase.from("item_photos").select("storage_path, jpeg_path, thumb_path").eq("item_id", id);
    const paths = (photos ?? []).flatMap((p) => [p.storage_path, p.jpeg_path, p.thumb_path]).filter(Boolean) as string[];
    if (paths.length) await supabase.storage.from(PHOTO_BUCKET).remove([...new Set(paths)]);
    const { error } = await supabase.from("items").delete().eq("id", id);
    if (error) throw new Error(error.message);
    refresh();
  });
}

export async function refreshQueue(): Promise<void> {
  refresh();
}
