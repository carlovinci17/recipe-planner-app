"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ISSUES, type IssueKey } from "@/lib/admin/rules";
import type { AiCover, CoverOutcome, DuplicateRecipe, HealthReport, TidyPlan } from "@/lib/admin/admin-service";
import { signedImageUrl } from "@/components/recipes/use-signed-image";
import {
  applyImageTidyAction,
  fillDetailsAction,
  healthCheckAction,
  listAiCoversAction,
  listCoverCandidatesAction,
  deleteRecipeAction,
  listDuplicatesAction,
  listScanCandidatesAction,
  listFillCandidatesAction,
  planImageTidyAction,
  removeAiCoverAction,
  scanImagesAction,
  suggestCoversAction,
} from "./actions";

export function AdminTools() {
  return (
    <div className="space-y-4">
      <ScanImagesTool />
      <HealthCheckTool />
      <SuggestCoversTool />
      <TidyImagesTool />
      <FillDetailsTool />
      <DuplicatesTool />
    </div>
  );
}

function Tool(props: { title: string; description: string; children: ReactNode }) {
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">{props.title}</CardTitle>
        <CardDescription>{props.description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">{props.children}</CardContent>
    </Card>
  );
}

function Progress({ done, total }: { done: number; total: number }) {
  const pct = total === 0 ? 0 : Math.round((done / total) * 100);
  return (
    <div className="space-y-1">
      <div className="h-2 overflow-hidden rounded-full bg-muted">
        <div className="h-full bg-primary transition-all" style={{ width: `${pct}%` }} />
      </div>
      <p className="text-xs text-muted-foreground">
        {done} of {total} recipes
      </p>
    </div>
  );
}

const mb = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MB`;

function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

// ---------------------------------------------------------------------------

function HealthCheckTool() {
  const [report, setReport] = useState<HealthReport | null>(null);
  const [filter, setFilter] = useState<IssueKey | null>(null);
  const [busy, setBusy] = useState(false);

  async function check() {
    setBusy(true);
    const res = await healthCheckAction();
    setBusy(false);
    if (!res.ok) return toast.error(res.error);
    setReport(res.data);
    setFilter(null);
  }

  const rows = report?.entries ?? null;
  const counts = (Object.keys(ISSUES) as IssueKey[])
    .map((k) => [k, rows?.filter((r) => r.issues.includes(k)).length ?? 0] as const)
    .filter(([, n]) => n > 0);
  const shown = rows?.filter((r) => !filter || r.issues.includes(filter)) ?? [];

  return (
    <Tool
      title="Recipe health check"
      description="Lists every recipe that's missing something: a photo of the dish, an image of the recipe (ingredients and method), ingredients, instructions, tags, a meal type, a cuisine or cooking times. Images are judged by what they show, once scanned. Click a recipe to fix it. Changes nothing."
    >
      <Button size="sm" variant="outline" onClick={check} disabled={busy}>
        {busy ? "Checking…" : rows ? "Check again" : "Check recipes"}
      </Button>
      {report && (
        <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
          <GroupStat label="Photo + recipe page" n={report.groups.complete} />
          <GroupStat label="Photo only (needs recipe page)" n={report.groups.photo_only} />
          <GroupStat label="Recipe page only (needs cover)" n={report.groups.page_only} />
          <GroupStat label="Neither" n={report.groups.neither} />
        </div>
      )}
      {report && report.unscanned > 0 && (
        <p className="text-xs text-muted-foreground">
          {report.unscanned} recipes&apos; images aren&apos;t scanned yet, so their photo and page results are a
          guess. Run Scan images above for exact results.
        </p>
      )}
      {rows && rows.length === 0 && <p className="text-sm">Every recipe has everything. 🎉</p>}
      {rows && rows.length > 0 && (
        <>
          <div className="flex flex-wrap gap-1.5">
            <FilterChip active={!filter} onClick={() => setFilter(null)}>
              All ({rows.length})
            </FilterChip>
            {counts.map(([k, n]) => (
              <FilterChip key={k} active={filter === k} onClick={() => setFilter(k)}>
                {ISSUES[k]} ({n})
              </FilterChip>
            ))}
          </div>
          <ul className="max-h-96 divide-y overflow-y-auto rounded-md border">
            {shown.map((r) => (
              <li key={r.id} className="space-y-1 px-3 py-2">
                <Link href={`/recipes/${r.id}`} className="text-sm font-medium hover:underline">
                  {r.title}
                </Link>
                {r.status !== "published" && (
                  <span className="ml-2 text-xs text-muted-foreground">({r.status.replace("_", " ")})</span>
                )}
                <div className="flex flex-wrap gap-1">
                  {r.issues.map((i) => (
                    <Badge key={i} variant="secondary" className="text-[10px] font-normal">
                      {ISSUES[i]}
                    </Badge>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </Tool>
  );
}

function GroupStat({ label, n }: { label: string; n: number }) {
  return (
    <div className="rounded-md border px-2 py-1.5">
      <div className="text-base font-semibold">{n}</div>
      <div className="text-muted-foreground">{label}</div>
    </div>
  );
}

function FilterChip(props: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={props.onClick}
      className={`rounded-full border px-2.5 py-0.5 text-xs ${props.active ? "border-primary bg-primary text-primary-foreground" : "hover:bg-accent"}`}
    >
      {props.children}
    </button>
  );
}

// ---------------------------------------------------------------------------

function TidyImagesTool() {
  const [plan, setPlan] = useState<TidyPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);

  async function check() {
    setBusy(true);
    const res = await planImageTidyAction();
    setBusy(false);
    if (!res.ok) return toast.error(res.error);
    setPlan(res.data);
    setProgress(null);
  }

  async function apply() {
    if (!plan) return;
    setBusy(true);
    let files = 0;
    let bytes = 0;
    let done = 0;
    setProgress({ done, total: plan.recipeIds.length });
    for (const batch of chunks(plan.recipeIds, 10)) {
      const res = await applyImageTidyAction(batch);
      if (!res.ok) {
        toast.error(res.error);
        break;
      }
      files += res.data.files;
      bytes += res.data.bytes;
      done += batch.length;
      setProgress({ done, total: plan.recipeIds.length });
    }
    setBusy(false);
    setPlan(null);
    toast.success(`Deleted ${files} extra images (${mb(bytes)}).`);
  }

  return (
    <Tool
      title="Tidy images"
      description="Keeps each recipe's chosen cover photo and its recipe page, and deletes the other pages saved during import. Only for published recipes that have a cover photo. A file still used by another recipe, or by an import that's still running, is never deleted. This also happens automatically when you publish a recipe."
    >
      {!plan && !progress && (
        <Button size="sm" variant="outline" onClick={check} disabled={busy}>
          {busy ? "Checking…" : "Check"}
        </Button>
      )}
      {plan && !progress && plan.files === 0 && plan.recipeIds.length === 0 && (
        <p className="text-sm">Nothing to tidy: every published recipe is down to its cover and recipe page.</p>
      )}
      {plan && !progress && (plan.files > 0 || plan.recipeIds.length > 0) && (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm">
            {plan.recipeIds.length} recipes · {plan.files} images to delete ({mb(plan.bytes)})
          </p>
          <Button size="sm" onClick={apply} disabled={busy}>
            Delete {plan.files} images
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setPlan(null)} disabled={busy}>
            Cancel
          </Button>
        </div>
      )}
      {progress && <Progress {...progress} />}
    </Tool>
  );
}

// ---------------------------------------------------------------------------

function FillDetailsTool() {
  const [todo, setTodo] = useState<Array<{ id: string; title: string }> | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [missed, setMissed] = useState<string[]>([]);

  async function check() {
    setBusy(true);
    const res = await listFillCandidatesAction();
    setBusy(false);
    if (!res.ok) return toast.error(res.error);
    setTodo(res.data);
    setProgress(null);
    setMissed([]);
  }

  async function apply() {
    if (!todo) return;
    setBusy(true);
    const titles = new Map(todo.map((r) => [r.id, r.title]));
    const notFilled: string[] = [];
    let done = 0;
    setProgress({ done, total: todo.length });
    for (const batch of chunks(todo.map((r) => r.id), 3)) {
      const res = await fillDetailsAction(batch);
      if (!res.ok) {
        toast.error(res.error);
        break;
      }
      for (const r of res.data) if (r.fields.length === 0) notFilled.push(titles.get(r.id) ?? r.id);
      done += batch.length;
      setProgress({ done, total: todo.length });
    }
    setBusy(false);
    setTodo(null);
    setMissed(notFilled);
    toast.success(`Filled details for ${done - notFilled.length} recipes.`);
  }

  return (
    <Tool
      title="Fill missing details"
      description="Uses AI to add tags, meal types, cuisines and diet types to recipes that don't have them. It only fills empty fields and never changes anything you've entered. Takes a few seconds per recipe."
    >
      {!todo && !busy && (
        <Button size="sm" variant="outline" onClick={check}>
          Check
        </Button>
      )}
      {todo && !progress && todo.length === 0 && (
        <p className="text-sm">Every recipe has tags, a meal type and a cuisine.</p>
      )}
      {todo && !progress && todo.length > 0 && (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm">{todo.length} recipes are missing tags, a meal type or a cuisine.</p>
          <Button size="sm" onClick={apply} disabled={busy}>
            Fill {todo.length} recipes
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setTodo(null)} disabled={busy}>
            Cancel
          </Button>
        </div>
      )}
      {progress && <Progress {...progress} />}
      {missed.length > 0 && (
        <p className="text-xs text-muted-foreground">
          The AI couldn&apos;t suggest anything for: {missed.join(", ")}. Add these by hand.
        </p>
      )}
    </Tool>
  );
}

// ---------------------------------------------------------------------------

function DuplicatesTool() {
  const [groups, setGroups] = useState<DuplicateRecipe[][] | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function check() {
    setBusy(true);
    const res = await listDuplicatesAction();
    setBusy(false);
    if (!res.ok) return toast.error(res.error);
    setGroups(res.data);
    setConfirming(null);
  }

  async function remove(id: string, title: string) {
    setBusy(true);
    const res = await deleteRecipeAction(id);
    setBusy(false);
    setConfirming(null);
    if (!res.ok) return toast.error(res.error);
    // Drop it from its group; a group left with one recipe has no duplicates.
    setGroups((prev) => prev?.map((g) => g.filter((r) => r.id !== id)).filter((g) => g.length > 1) ?? null);
    toast.success(`Deleted “${title}”.`);
  }

  return (
    <Tool
      title="Find duplicates"
      description="Finds recipes with the same name. The oldest copy is marked “Original”. Delete removes a copy for good, along with its photos and any planner entries for it. It asks you to confirm and can't be undone."
    >
      <Button size="sm" variant="outline" onClick={check} disabled={busy}>
        {busy ? "Checking…" : groups ? "Check again" : "Check"}
      </Button>
      {groups && groups.length === 0 && <p className="text-sm">No duplicates found.</p>}
      {groups?.map((g) => (
        <ul key={g[0]!.id} className="divide-y rounded-md border">
          {g.map((r, i) => (
            <li key={r.id} className="flex items-center justify-between gap-3 px-3 py-2">
              <div className="min-w-0">
                <Link href={`/recipes/${r.id}`} className="block truncate text-sm font-medium hover:underline">
                  {r.title}
                </Link>
                <p className="text-xs text-muted-foreground">
                  {i === 0 ? "Original · " : ""}
                  {new Date(r.createdAt).toLocaleDateString()} · {r.ingredientCount} ingredients ·{" "}
                  {r.hasPhoto ? "has photo" : "no photo"}
                  {r.status !== "published" ? ` · ${r.status.replace("_", " ")}` : ""}
                </p>
              </div>
              {confirming === r.id ? (
                <div className="flex shrink-0 gap-1">
                  <Button size="sm" variant="destructive" onClick={() => remove(r.id, r.title)} disabled={busy}>
                    Yes, delete
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setConfirming(null)} disabled={busy}>
                    Keep
                  </Button>
                </div>
              ) : (
                <Button size="sm" variant="outline" onClick={() => setConfirming(r.id)} disabled={busy}>
                  Delete
                </Button>
              )}
            </li>
          ))}
        </ul>
      ))}
    </Tool>
  );
}

// ---------------------------------------------------------------------------

const DISMISSED_KEY = "admin.aiCovers.reviewed";

function SuggestCoversTool() {
  const [todo, setTodo] = useState<Array<{ id: string; title: string }> | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [outcomes, setOutcomes] = useState<Map<string, CoverOutcome>>(new Map());
  const [covers, setCovers] = useState<AiCover[] | null>(null);
  const [unscanned, setUnscanned] = useState(0);
  const [reviewed, setReviewed] = useState<Set<string>>(() => {
    if (typeof window === "undefined") return new Set();
    try {
      return new Set(JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? "[]") as string[]);
    } catch {
      return new Set();
    }
  });

  async function check() {
    setBusy(true);
    const res = await listCoverCandidatesAction();
    setBusy(false);
    if (!res.ok) return toast.error(res.error);
    setTodo(res.data.todo);
    setUnscanned(res.data.unscanned);
    setProgress(null);
  }

  async function loadCovers() {
    const res = await listAiCoversAction();
    if (!res.ok) return toast.error(res.error);
    setCovers(res.data);
  }

  async function run() {
    if (!todo) return;
    setBusy(true);
    const results = new Map(outcomes);
    let done = 0;
    setProgress({ done, total: todo.length });
    for (const batch of chunks(todo.map((r) => r.id), 2)) {
      const res = await suggestCoversAction(batch);
      if (!res.ok) {
        toast.error(res.error);
        break;
      }
      for (const o of res.data) results.set(o.id, o);
      done += batch.length;
      setProgress({ done, total: todo.length });
      setOutcomes(new Map(results));
    }
    setBusy(false);
    setTodo(null);
    const made = [...results.values()].filter((o) => o.outcome === "cropped").length;
    toast.success(`Made ${made} covers. Check them below.`);
    await loadCovers();
  }

  function markReviewed(id: string) {
    setReviewed((prev) => {
      const next = new Set(prev).add(id);
      localStorage.setItem(DISMISSED_KEY, JSON.stringify([...next]));
      return next;
    });
  }

  async function remove(id: string) {
    const res = await removeAiCoverAction(id);
    if (!res.ok) return toast.error(res.error);
    setCovers((prev) => prev?.filter((c) => c.id !== id) ?? null);
    toast.success("Cover removed.");
  }

  const toReview = covers?.filter((c) => !reviewed.has(c.id)) ?? [];
  const missed = [...outcomes.values()].filter((o) => o.outcome !== "cropped");

  return (
    <Tool
      title="Suggest covers"
      description="For recipes whose images show no photo of the dish, AI looks through the recipe's pages, finds the photo of that dish and crops it into a cover. Then you check each one here: Looks good, Adjust (opens the crop tool) or Remove. Costs about 0.2 cents per recipe in Azure AI."
    >
      <div className="flex flex-wrap gap-2">
        {!todo && !progress && (
          <Button size="sm" variant="outline" onClick={check} disabled={busy}>
            {busy ? "Checking…" : "Check"}
          </Button>
        )}
        {!progress && (
          <Button size="sm" variant="ghost" onClick={loadCovers} disabled={busy}>
            Review AI covers
          </Button>
        )}
      </div>
      {todo && !progress && unscanned > 0 && (
        <p className="text-xs text-muted-foreground">
          {unscanned} recipes aren&apos;t scanned yet and are left out (they may already have a photo). Run Scan
          images first.
        </p>
      )}
      {todo && !progress && todo.length === 0 && (
        <p className="text-sm">Every scanned recipe already has a photo of the dish.</p>
      )}
      {todo && !progress && todo.length > 0 && (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm">
            {todo.length} recipes have no photo of the dish (about {Math.max(1, Math.round(todo.length * 0.2))}¢).
          </p>
          <Button size="sm" onClick={run} disabled={busy}>
            Suggest {todo.length} covers
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setTodo(null)} disabled={busy}>
            Cancel
          </Button>
        </div>
      )}
      {progress && busy && <Progress {...progress} />}
      {missed.length > 0 && !busy && (
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">No cover made for {missed.length} recipes</summary>
          <ul className="mt-1 space-y-0.5">
            {missed.map((o) => (
              <li key={o.id}>
                <Link href={`/recipes/${o.id}`} className="hover:underline">
                  {o.title}
                </Link>
                : {o.outcome === "no_photo" ? "no photo of this dish found" : o.reason}
              </li>
            ))}
          </ul>
        </details>
      )}
      {covers && toReview.length === 0 && <p className="text-sm">No AI covers waiting for review.</p>}
      {toReview.length > 0 && (
        <>
          <div className="flex items-center justify-between">
            <p className="text-sm font-medium">{toReview.length} covers to check</p>
            <Button size="sm" variant="ghost" onClick={() => toReview.forEach((c) => markReviewed(c.id))}>
              All look good
            </Button>
          </div>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {toReview.map((c) => {
              const o = outcomes.get(c.id);
              const edit = c.status === "needs_review" ? `/recipes/${c.id}/review` : `/recipes/${c.id}/edit`;
              return (
                <div key={c.id} className="overflow-hidden rounded-md border">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={signedImageUrl(c.coverPath, "recipe-images", { width: 400, height: 300 })}
                    alt={c.title}
                    className="aspect-[4/3] w-full object-cover"
                    loading="lazy"
                  />
                  <div className="space-y-1.5 p-2">
                    <p className="line-clamp-2 text-xs font-medium">{c.title}</p>
                    {o?.confidence && o.confidence !== "high" && (
                      <Badge variant="secondary" className="text-[10px] font-normal">
                        AI was {o.confidence === "low" ? "unsure" : "fairly sure"}
                      </Badge>
                    )}
                    <div className="flex flex-wrap gap-1">
                      <Button size="sm" className="h-7 px-2 text-xs" onClick={() => markReviewed(c.id)}>
                        Looks good
                      </Button>
                      <Button size="sm" variant="outline" className="h-7 px-2 text-xs" asChild>
                        <Link href={edit}>Adjust</Link>
                      </Button>
                      <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => remove(c.id)}>
                        Remove
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}
    </Tool>
  );
}

// ---------------------------------------------------------------------------

function ScanImagesTool() {
  const [todo, setTodo] = useState<Array<{ id: string; title: string; images: number }> | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);

  async function check() {
    setBusy(true);
    const res = await listScanCandidatesAction();
    setBusy(false);
    if (!res.ok) return toast.error(res.error);
    setTodo(res.data);
    setProgress(null);
  }

  async function run() {
    if (!todo) return;
    setBusy(true);
    let done = 0;
    let failed = 0;
    setProgress({ done, total: todo.length });
    for (const batch of chunks(todo.map((r) => r.id), 3)) {
      const res = await scanImagesAction(batch);
      if (!res.ok) {
        toast.error(res.error);
        break;
      }
      failed += res.data.filter((r) => r.error).length;
      done += batch.length;
      setProgress({ done, total: todo.length });
    }
    setBusy(false);
    setTodo(null);
    if (failed > 0) toast.warning(`Scanned ${done - failed} recipes; ${failed} failed. Run it again to retry them.`);
    else toast.success(`Scanned ${done} recipes. Run the health check to see the results.`);
  }

  const images = todo?.reduce((n, r) => n + r.images, 0) ?? 0;

  return (
    <Tool
      title="Scan images"
      description="AI looks at each recipe's images once and records what they show: a photo of the dish, the ingredients, the method, and whether the photo and the recipe text belong to this recipe (an import can save the wrong page). The health check and Suggest covers use this. New imports are scanned automatically. Costs about 0.07 cents per image."
    >
      {!todo && !progress && (
        <Button size="sm" variant="outline" onClick={check} disabled={busy}>
          {busy ? "Checking…" : "Check"}
        </Button>
      )}
      {todo && !progress && todo.length === 0 && <p className="text-sm">Every recipe&apos;s images are scanned.</p>}
      {todo && !progress && todo.length > 0 && (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm">
            {todo.length} recipes, {images} images to scan (about {Math.max(1, Math.round(images * 0.07))}¢).
          </p>
          <Button size="sm" onClick={run} disabled={busy}>
            Scan {images} images
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setTodo(null)} disabled={busy}>
            Cancel
          </Button>
        </div>
      )}
      {progress && busy && <Progress {...progress} />}
    </Tool>
  );
}
