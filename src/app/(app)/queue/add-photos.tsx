"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { processPhoto } from "@/lib/photo-upload";
import { countFor, keep, sendAll } from "@/lib/outbox";
import { SquareCamera } from "@/components/square-camera";
import { refreshQueue } from "./actions";

/** Take photos, or pick ones already taken. Both land in the same pile. Photos become JPEG on the phone by themselves. */
export function AddPhotos({ workspaceId, disabled }: { workspaceId: string; disabled: boolean }) {
  const [camera, setCamera] = useState(false);
  const [preparing, setPreparing] = useState(0);
  const [left, setLeft] = useState(0);
  const [notes, setNotes] = useState<string[]>([]);
  const sending = useRef(false);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const fileRef = useRef<HTMLInputElement>(null);

  const send = useCallback(async () => {
    if (sending.current) return;
    sending.current = true;
    try {
      const r = await sendAll(workspaceId, setLeft);
      setLeft(r.left);
      const n: string[] = [];
      if (r.problem) n.push(`${r.left} photo${r.left === 1 ? " is" : "s are"} still on this device (${r.problem}). Nothing is lost.`);
      if (r.refused) n.push(`${r.refused} file${r.refused === 1 ? " wasn't" : "s weren't"} a photo Sale Away can use.`);
      if (r.alreadyUsed) n.push(`${r.alreadyUsed} photo${r.alreadyUsed === 1 ? " was" : "s were"} already used in an item, so skipped.`);
      if (n.length) setNotes(n);
      if (r.sent) await refreshQueue().catch(() => undefined);
    } catch {
      setNotes(["Sale Away can't reach the photos kept on this device. Close and reopen the app."]);
    } finally {
      sending.current = false;
    }
  }, [workspaceId]);

  // Anything left from last time (app closed, no signal) goes up now, and again when signal returns
  useEffect(() => {
    const resume = () => void countFor(workspaceId).then((n) => (n ? send() : undefined), () => undefined);
    resume();
    window.addEventListener("online", resume);
    return () => window.removeEventListener("online", resume);
  }, [workspaceId, send]);

  /** One at a time, so a big batch doesn't run the phone out of memory and the order is kept. */
  function add(files: File[]) {
    setNotes([]);
    setPreparing((n) => n + files.length);
    for (const file of files) {
      chain.current = chain.current.then(async () => {
        try {
          const p = await processPhoto(file);
          if (!p.converted) throw new Error("unreadable");
          await keep(workspaceId, p.full);
          void send();
        } catch (e) {
          const why = e instanceof Error && e.message === "unreadable" ? "couldn't be opened on this device" : "couldn't be kept (storage may be full)";
          setNotes((n) => [...n, `${file.name} ${why}.`]);
        } finally {
          setPreparing((n) => n - 1);
        }
      });
    }
    // A last pass, in case the final photo was kept just as a send was finishing
    chain.current = chain.current.then(() => new Promise<void>((r) => setTimeout(r, 300))).then(() => send());
  }

  const busy = preparing + left;
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-3">
        <button type="button" className="btn-primary bg-coral" disabled={disabled} onClick={() => setCamera(true)}>
          Take photos
        </button>
        <button type="button" className="btn-secondary" disabled={disabled} onClick={() => fileRef.current?.click()}>
          Add photos
        </button>
      </div>
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (files.length) add(files);
        }}
      />
      {busy > 0 && <p className="text-sm font-medium">Uploading, about {busy} to go. Keep the app open.</p>}
      {notes.map((n, i) => (
        <p key={i} className="text-sm text-danger">
          {n}
        </p>
      ))}
      {left > 0 && notes.length > 0 && (
        <button type="button" className="btn-small" onClick={() => { setNotes([]); void send(); }}>
          Try again
        </button>
      )}
      {camera && (
        <SquareCamera
          onCapture={(f) => add([f])}
          onClose={() => setCamera(false)}
          onFallback={() => {
            setCamera(false);
            fileRef.current?.click();
          }}
        />
      )}
    </div>
  );
}
