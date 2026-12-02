"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { generateListing } from "../items/ai-actions";
import { refreshQueue, type BatchDefaults } from "./actions";
import { importInboxItem, setAside, removeInboxPhotos, restoreInboxPhotos, sortInbox, type InboxPhoto, type Found, type FoundGroup } from "./inbox-actions";
import { AddPhotos } from "./add-photos";
import { DataList, Field, MoneyInput } from "@/components/fields";
import { PackageFields } from "@/components/package-fields";
import type { SourceOption } from "@/lib/data/lookups";

const CONDITIONS: [string, string][] = [
  ["pre_owned:good", "Pre-owned, good"],
  ["pre_owned:excellent", "Pre-owned, excellent"],
  ["pre_owned:acceptable", "Pre-owned, acceptable"],
  ["new:", "New"],
  [":", "Not set (pick on each item)"],
];

type Group = FoundGroup & { key: string };
type Step = { state: "waiting" | "copying" | "saved" | "writing" | "done" | "error"; note?: string };
const NO_PKG = { weight_oz: null, length_in: null, width_in: null, height_in: null };

export function InboxImport({
  workspaceId,
  waiting,
  removed,
  geminiAvailable,
  sources,
  storageLocations,
}: {
  workspaceId: string;
  waiting: InboxPhoto[];
  removed: InboxPhoto[];
  geminiAvailable: boolean;
  sources: SourceOption[];
  storageLocations: string[];
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<"finding" | "working" | null>(null);
  const [found, setFound] = useState<Found | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [ignored, setIgnored] = useState<string[]>([]);
  const [steps, setSteps] = useState<Step[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<string | null>(null);
  const [sourceId, setSourceId] = useState("");
  const [storage, setStorage] = useState("");
  const [cost, setCost] = useState("");
  const [condition, setCondition] = useState("pre_owned:good");

  async function find(oneItem: boolean) {
    setBusy("finding");
    setError(null);
    setSummary(null);
    setSteps([]);
    setPicked(new Set());
    try {
      const r = await sortInbox(waiting.map((w) => w.id), oneItem);
      if (!r.ok) return setError(r.error);
      setFound(r.data!);
      setGroups(r.data!.groups.map((g) => ({ ...g, key: crypto.randomUUID() })));
      setIgnored(r.data!.ignored);
    } catch {
      setError("Lost the connection while sorting. Nothing was changed; try again.");
    } finally {
      setBusy(null);
    }
  }
  const change = (fn: () => Promise<{ ok: boolean; error?: string }>) =>
    start(async () => {
      setError(null);
      const r = await fn().catch(() => ({ ok: false, error: "Lost the connection. Try again." }));
      if (!r.ok) setError(r.error ?? "Something went wrong.");
      else setPicked(new Set());
    });
  const toggle = (id: string) =>
    setPicked((s) => {
      const n = new Set(s);
      if (!n.delete(id)) n.add(id);
      return n;
    });

  const urlOf = new Map(found?.photos.map((p) => [p.id, p.url]) ?? []);
  const order = new Map(found?.photos.map((p, i) => [p.id, i]) ?? []);
  const inOrder = (ids: string[]) => [...ids].sort((a, b) => order.get(a)! - order.get(b)!);

  const split = (gi: number, k: number) =>
    setGroups((gs) =>
      gs.flatMap((g, i) =>
        i !== gi
          ? [g]
          : [
              { ...g, products: g.products.slice(0, k), notes: [], pkg: NO_PKG, noteText: null },
              { ...g, key: crypto.randomUUID(), products: g.products.slice(k) },
            ]
      )
    );
  const join = (gi: number) =>
    setGroups((gs) => {
      const [a, b] = [gs[gi - 1], gs[gi]];
      // Two cards that differ: leave the package blank rather than pick one
      const clash = a.notes.length && b.notes.length && JSON.stringify(a.pkg) !== JSON.stringify(b.pkg);
      const merged: Group = {
        ...a,
        key: crypto.randomUUID(),
        products: inOrder([...a.products, ...b.products]),
        notes: [...a.notes, ...b.notes],
        pkg: clash ? NO_PKG : a.notes.length ? a.pkg : b.pkg,
        noteText: [a.noteText, b.noteText].filter(Boolean).join(" / ") || null,
      };
      return gs.flatMap((g, i) => (i === gi - 1 ? [merged] : i === gi ? [] : [g]));
    });
  const leaveOut = (id: string) => {
    setGroups((gs) =>
      gs.map((g) => ({ ...g, products: g.products.filter((p) => p !== id) })).filter((g) => g.products.length || g.notes.length)
    );
    setIgnored((l) => inOrder([...l, id]));
  };
  /** Put a left-out photo back with the item photographed just before it. */
  const putBack = (id: string) => {
    setIgnored((l) => l.filter((x) => x !== id));
    setGroups((gs) => {
      if (!gs.length) return [{ key: crypto.randomUUID(), products: [id], notes: [], pkg: NO_PKG, noteText: null }];
      let at = 0;
      gs.forEach((g, i) => {
        if (g.products.some((p) => order.get(p)! < order.get(id)!)) at = i;
      });
      return gs.map((g, i) => (i === at ? { ...g, products: inOrder([...g.products, id]) } : g));
    });
  };

  async function run() {
    if (!found) return;
    const items = groups.filter((g) => g.products.length);
    const [cond, grade] = condition.split(":");
    const d: BatchDefaults = {
      sourceId: sourceId || null,
      storage: storage.trim() || null,
      cost: cost.trim() === "" ? null : Number(cost),
      condition: cond === "new" || cond === "pre_owned" ? cond : null,
      grade: grade === "excellent" || grade === "good" || grade === "acceptable" ? grade : null,
    };
    if (d.cost !== null && !(d.cost >= 0)) return setError("Cost each should be a number.");
    setBusy("working");
    setError(null);
    const state: Step[] = items.map(() => ({ state: "waiting" }));
    const mark = (i: number, s: Step) => {
      state[i] = s;
      setSteps([...state]);
    };
    setSteps([...state]);

    // 1. Copy every photo first; an item is only "saved" once all its photos are in Sale Away and checked
    for (let i = 0; i < items.length; i++) {
      mark(i, { state: "copying" });
      let r: { ok: boolean; error?: string } = { ok: false };
      // The same id each try, so a reply lost on the way can't make a second item
      for (let attempt = 0; attempt < 2 && !r.ok; attempt++) {
        r = await importInboxItem(items[i].key, items[i].products, items[i].notes, items[i].pkg, d).catch(() => ({
          ok: false,
          error: "Lost the connection",
        }));
      }
      mark(i, r.ok ? { state: "saved" } : { state: "error", note: r.error });
    }
    const saved = items.map((g, i) => ({ g, i })).filter(({ i }) => state[i].state === "saved");
    const failed = items.length - saved.length;

    // 2. Take the left-out pictures out of the inbox (she can put them back for 30 days)
    const aside = [...ignored, ...groups.filter((g) => !g.products.length).flatMap((g) => g.notes)];
    let msg = `${saved.length} of ${items.length} item${items.length === 1 ? "" : "s"} saved.`;
    if (failed) msg += ` ${failed} didn't save; those photos are still waiting here. Press the button again to retry.`;
    if (aside.length) {
      const r = await setAside(aside).catch(() => ({ ok: false }));
      msg += r.ok ? ` ${aside.length} picture${aside.length === 1 ? "" : "s"} left out.` : " The left-out pictures are still waiting here.";
    }
    setSummary(msg);

    // 3. Write the listings
    for (const { g, i } of geminiAvailable ? saved : []) {
      mark(i, { state: "writing" });
      const write = () => generateListing(g.key, null).catch(() => ({ ok: false as const, error: "Lost the connection" }));
      let r = await write();
      if (!r.ok && /busy|quota/i.test(r.error)) {
        await new Promise((t) => setTimeout(t, 30_000));
        r = await write();
      }
      mark(i, r.ok ? { state: "done", note: r.data!.suggestion.title } : { state: "error", note: `Saved, but no listing yet: ${r.error}` });
      await refreshQueue().catch(() => undefined);
    }
    setFound(null);
    setGroups([]);
    setIgnored([]);
    setBusy(null);
    await refreshQueue().catch(() => undefined);
    // Doing just one today: go straight to its page, like adding it by hand
    if (items.length === 1 && saved.length === 1) router.push(`/items/${saved[0].g.key}`);
  }

  const count = groups.filter((g) => g.products.length).length;

  return (
    <section className="card space-y-4 p-4">
      <h2 className="font-semibold">1. Photos</h2>
      {!found && <AddPhotos workspaceId={workspaceId} disabled={!!busy} />}
      {found ? null : !waiting.length ? (
        <p className="text-sm text-muted">Photograph an item, then its card, then the next item. They all land here.</p>
      ) : (
        <>
          <p className="text-sm">
            <strong>
              {waiting.length} photo{waiting.length === 1 ? "" : "s"} waiting.
            </strong>{" "}
            <span className="text-muted">Tap any bad ones to remove them first.</span>
          </p>
          <div className="grid max-h-96 grid-cols-4 gap-2 overflow-y-auto sm:grid-cols-8">
            {waiting.map((w) => (
              <button
                key={w.id}
                type="button"
                disabled={!!busy || pending}
                onClick={() => toggle(w.id)}
                aria-pressed={picked.has(w.id)}
                aria-label="Select photo"
                className={`overflow-hidden rounded-lg border-4 ${picked.has(w.id) ? "border-danger" : "border-transparent"}`}
              >
                {/* eslint-disable-next-line @next/next/no-img-element -- signed storage URL */}
                <img src={w.url} alt="" loading="lazy" className={`aspect-square w-full object-cover ${picked.has(w.id) ? "opacity-50" : ""}`} />
              </button>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            {picked.size > 0 && (
              <button type="button" className="btn-small text-danger" disabled={pending} onClick={() => change(() => removeInboxPhotos([...picked]))}>
                Remove {picked.size} photo{picked.size === 1 ? "" : "s"}
              </button>
            )}
            <button type="button" className="btn-small" disabled={!!busy || pending} onClick={() => start(() => refreshQueue())}>
              Check for more
            </button>
          </div>
          <button type="button" className="btn-primary w-full" disabled={!!busy || pending || picked.size > 0 || !geminiAvailable} onClick={() => find(false)}>
            {busy === "finding" ? "Sorting…" : "Sort into items"}
          </button>
          <button type="button" className="btn-secondary w-full" disabled={!!busy || pending || picked.size > 0 || !geminiAvailable} onClick={() => find(true)}>
            These are all one item
          </button>
        </>
      )}
      {!geminiAvailable && <p className="text-sm text-muted">Sorting needs the Gemini key on the server.</p>}
      {!found && !!removed.length && (
        <details>
          <summary className="cursor-pointer text-sm text-muted">Recently removed ({removed.length}) · kept 30 days</summary>
          <div className="mt-2 flex flex-wrap gap-2">
            {removed.map((w) => (
              <button key={w.id} type="button" disabled={pending} onClick={() => change(() => restoreInboxPhotos([w.id]))} aria-label="Put this photo back">
                {/* eslint-disable-next-line @next/next/no-img-element -- signed storage URL */}
                <img src={w.url} alt="" loading="lazy" className="h-16 w-16 rounded-lg object-cover opacity-60" />
              </button>
            ))}
          </div>
          <p className="mt-1 text-xs text-muted">Tap one to put it back.</p>
        </details>
      )}
      {error && <p className="text-sm text-danger">{error}</p>}

      {found && !busy && (
        <>
          <p className="text-sm">
            <strong>
              {found.photos.length} photos → {count} item{count === 1 ? "" : "s"}
            </strong>
            {found.later > 0 && <span className="text-muted"> · {found.later} more for the next press</span>}
          </p>
          <p className="text-xs text-muted">Tap a photo to start a new item there, or × to leave it out.</p>
          <ol className="space-y-3">
            {groups.map((g, gi) => (
              <li key={g.key} className="space-y-2 rounded-xl border border-border p-2">
                <div className="flex items-center justify-between text-sm">
                  <span className="font-medium">{g.products.length ? `Item ${gi + 1}` : "Card with no photos"}</span>
                  {gi > 0 && (
                    <button type="button" className="btn-small" onClick={() => join(gi)}>
                      Join above
                    </button>
                  )}
                </div>
                <div className="flex gap-2 overflow-x-auto">
                  {g.products.map((id, k) => (
                    <div key={id} className="relative shrink-0">
                      <button type="button" disabled={k === 0} onClick={() => split(gi, k)} aria-label={k === 0 ? "Cover photo" : "Start a new item here"}>
                        {/* eslint-disable-next-line @next/next/no-img-element -- inline preview */}
                        <img src={urlOf.get(id)} alt="" className={`h-20 w-20 rounded-lg object-cover ${k === 0 ? "ring-2 ring-accent" : ""}`} />
                      </button>
                      <button
                        type="button"
                        className="absolute top-0 right-0 h-7 w-7 rounded-full bg-surface text-sm"
                        onClick={() => leaveOut(id)}
                        aria-label="Leave this photo out"
                      >
                        ×
                      </button>
                    </div>
                  ))}
                  {g.notes.map((id) => (
                    // eslint-disable-next-line @next/next/no-img-element -- inline preview
                    <img key={id} src={urlOf.get(id)} alt="Note card" className="h-20 w-20 shrink-0 rounded-lg border-2 border-dashed border-coral object-cover" />
                  ))}
                </div>
                {g.noteText && <p className="text-xs text-muted">Card says: {g.noteText}</p>}
                {g.products.length > 0 && (
                  <details>
                    <summary className="cursor-pointer text-xs">
                      {g.pkg.weight_oz ? `${Math.floor(g.pkg.weight_oz / 16)} lb ${Math.round((g.pkg.weight_oz % 16) * 100) / 100} oz` : "No weight"} ·{" "}
                      {g.pkg.length_in ? `${g.pkg.length_in} × ${g.pkg.width_in} × ${g.pkg.height_in} in` : "no box size"} · change
                    </summary>
                    <div className="mt-2">
                      <PackageFields
                        key={`${g.key}-${g.notes.length}`}
                        initial={{ weightOz: g.pkg.weight_oz, lengthIn: g.pkg.length_in, widthIn: g.pkg.width_in, heightIn: g.pkg.height_in }}
                        onChange={(v) =>
                          setGroups((gs) =>
                            gs.map((x) =>
                              x.key === g.key ? { ...x, pkg: { weight_oz: v.weightOz, length_in: v.lengthIn, width_in: v.widthIn, height_in: v.heightIn } } : x
                            )
                          )
                        }
                      />
                    </div>
                  </details>
                )}
              </li>
            ))}
          </ol>
          {!!ignored.length && (
            <div className="space-y-2">
              <p className="text-sm font-medium">Left out ({ignored.length}) · tap one to put it back</p>
              <div className="flex flex-wrap gap-2">
                {ignored.map((id) => (
                  <button key={id} type="button" onClick={() => putBack(id)} aria-label="Put this photo back">
                    {/* eslint-disable-next-line @next/next/no-img-element -- inline preview */}
                    <img src={urlOf.get(id)} alt="" className="h-16 w-16 rounded-lg object-cover opacity-60" />
                  </button>
                ))}
              </div>
              <p className="text-xs text-muted">These won&apos;t be listed. They&apos;re kept under “Recently removed” for 30 days.</p>
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <Field label="Trip (all items)">
              <select className="input" value={sourceId} onChange={(e) => setSourceId(e.target.value)}>
                <option value="">None</option>
                {sources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.lot_code} {s.place ? `· ${s.place}` : ""}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Storage spot (all items)">
              <input className="input" list="od-storage" value={storage} onChange={(e) => setStorage(e.target.value)} autoComplete="off" />
            </Field>
            <Field label="Cost each">
              <MoneyInput value={cost} onChange={(e) => setCost(e.target.value)} />
            </Field>
            <Field label="Condition (all items)">
              <select className="input" value={condition} onChange={(e) => setCondition(e.target.value)}>
                {CONDITIONS.map(([v, label]) => (
                  <option key={v} value={v}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <DataList id="od-storage" options={storageLocations} />
          <div className="flex gap-2">
            <button type="button" className="btn-secondary" onClick={() => setFound(null)}>
              Cancel
            </button>
            <button type="button" className="btn-primary flex-1" disabled={!count && !ignored.length} onClick={run}>
              {count ? `Make ${count} item${count === 1 ? "" : "s"} and write listings` : "Set these aside"}
            </button>
          </div>
        </>
      )}

      {busy === "working" && <p className="text-sm font-medium">Working… keep this screen open.</p>}
      {summary && <p className="rounded-xl bg-coral/10 px-3 py-2 text-sm">{summary}</p>}
      {!!steps.length && (
        <ul className="space-y-1 text-sm">
          {steps.map((s, i) => (
            <li key={i} className="flex gap-2">
              <span className="w-16 shrink-0 text-muted">Item {i + 1}</span>
              <span className={s.state === "error" ? "text-danger" : s.state === "done" ? "text-ok" : "text-muted"}>
                {{ waiting: "Waiting", copying: "Copying photos…", saved: "Saved", writing: "Writing listing…", done: s.note, error: s.note }[s.state]}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
