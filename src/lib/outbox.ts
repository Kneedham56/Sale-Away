"use client";

// Photos wait here (in the browser's own storage) until Sale Away confirms each one arrived, so closing the app,
// losing signal or a dead battery doesn't lose a photo taken with the in-app camera.

type Entry = { id?: number; ws: string; bytes: ArrayBuffer };

function open(): Promise<IDBDatabase> {
  return new Promise((ok, no) => {
    const r = indexedDB.open("sale-away-outbox", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("photos", { keyPath: "id", autoIncrement: true });
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((ok, no) => {
      const t = db.transaction("photos", mode);
      const r = fn(t.objectStore("photos"));
      t.oncomplete = () => ok(r.result);
      t.onerror = t.onabort = () => no(t.error ?? r.error);
    });
  } finally {
    db.close();
  }
}

/** Throws if the photo couldn't be kept (phone storage full or private browsing), so she's told right away. */
export async function keep(ws: string, photo: Blob): Promise<void> {
  const bytes = await photo.arrayBuffer();
  await tx("readwrite", (s) => s.add({ ws, bytes } satisfies Entry));
}

async function idsFor(ws: string): Promise<number[]> {
  const ids = (await tx("readonly", (s) => s.getAllKeys())) as number[];
  const mine: number[] = [];
  for (const id of ids) if (((await tx("readonly", (s) => s.get(id))) as Entry | undefined)?.ws === ws) mine.push(id);
  return mine;
}

export async function countFor(ws: string): Promise<number> {
  return (await idsFor(ws)).length;
}

export type SendResult = { sent: number; left: number; refused: number; alreadyUsed: number; problem: string | null };

/** Sends waiting photos one at a time (so they arrive in the order taken). One is dropped only after a clear answer. */
export async function sendAll(ws: string, onProgress: (left: number) => void): Promise<SendResult> {
  const out: SendResult = { sent: 0, left: 0, refused: 0, alreadyUsed: 0, problem: null };
  // Photos can be added while sending, so look again until there are none
  for (let ids = await idsFor(ws); ids.length; ids = await idsFor(ws)) {
    for (let i = 0; i < ids.length; i++) {
      onProgress(ids.length - i);
      const entry = (await tx("readonly", (s) => s.get(ids[i]))) as Entry | undefined;
      if (!entry) continue;
      let res: Response | null = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        res = await fetch("/api/inbox/upload", {
          method: "POST",
          headers: { "content-type": "image/jpeg", "x-business": ws },
          body: entry.bytes,
        }).catch(() => null);
        if (res && res.status < 500) break;
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      }
      const answer = (await res?.json().catch(() => null)) as { ok?: boolean; used?: boolean; error?: string } | null;
      if (res?.ok && answer?.ok) {
        if (answer.used) out.alreadyUsed++;
        else out.sent++;
      } else if (res && (res.status === 413 || res.status === 415)) {
        out.refused++; // not a photo it can ever accept
      } else {
        // No signal, signed out, or the inbox is full: keep them all and try again later
        out.left = ids.length - i;
        out.problem = answer?.error ?? "No connection";
        return out;
      }
      await tx("readwrite", (s) => s.delete(ids[i]));
    }
  }
  onProgress(0);
  return out;
}
