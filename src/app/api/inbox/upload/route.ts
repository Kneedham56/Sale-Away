import { NextResponse, type NextRequest } from "next/server";
import { currentMember } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { MAX_UPLOAD, receivePhoto, UploadError } from "@/lib/inbox/store";

export const maxDuration = 60;

// One JPEG per request from the signed-in app. x-business says whose photo it is (it may have been taken before she
// switched businesses), and must be one she belongs to. Being a custom header, other websites can't send it.
export async function POST(request: NextRequest) {
  try {
    const me = await currentMember();
    if (!me) return NextResponse.json({ error: "Sign in again" }, { status: 401 });
    const ws = request.headers.get("x-business");
    if (!me.workspaces.some((w) => w.id === ws)) return NextResponse.json({ error: "Open the right business first" }, { status: 403 });
    if (Number(request.headers.get("content-length") ?? 0) > MAX_UPLOAD) throw new UploadError("That photo is too big.", 413);
    const r = await receivePhoto(createAdminClient(), ws!, Buffer.from(await request.arrayBuffer()));
    return NextResponse.json({ ok: true, ...r });
  } catch (e) {
    if (e instanceof UploadError) return NextResponse.json({ error: e.message }, { status: e.status });
    console.error("inbox upload", e);
    return NextResponse.json({ error: "Sale Away couldn't save that photo" }, { status: 500 });
  }
}
