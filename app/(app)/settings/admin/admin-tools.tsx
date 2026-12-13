"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ISSUES, type IssueKey } from "@/lib/admin/rules";
import type { DuplicateRecipe, HealthEntry, TidyPlan } from "@/lib/admin/admin-service";
import {
  applyImageTidyAction,
  fillDetailsAction,
  healthCheckAction,
  listDuplicatesAction,
  listFillCandidatesAction,
  planImageTidyAction,
  setArchivedAction,
} from "./actions";

export function AdminTools() {
  return (
    <div className="space-y-4">
      <HealthCheckTool />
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
  const [rows, setRows] = useState<HealthEntry[] | null>(null);
  const [filter, setFilter] = useState<IssueKey | null>(null);
  const [busy, setBusy] = useState(false);

  async function check() {
    setBusy(true);
    const res = await healthCheckAction();
    setBusy(false);
    if (!res.ok) return toast.error(res.error);
    setRows(res.data);
    setFilter(null);
  }

  const counts = (Object.keys(ISSUES) as IssueKey[])
    .map((k) => [k, rows?.filter((r) => r.issues.includes(k)).length ?? 0] as const)
    .filter(([, n]) => n > 0);
  const shown = rows?.filter((r) => !filter || r.issues.includes(filter)) ?? [];

  return (
    <Tool
      title="Recipe health check"
      description="Lists every recipe that's missing something: a dish photo, the recipe page, ingredients, instructions, tags, a meal type, a cuisine or cooking times. Click a recipe to fix it. Changes nothing."
    >
      <Button size="sm" variant="outline" onClick={check} disabled={busy}>
        {busy ? "Checking…" : rows ? "Check again" : "Check recipes"}
      </Button>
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
  const [archived, setArchivedIds] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  async function check() {
    setBusy(true);
    const res = await listDuplicatesAction();
    setBusy(false);
    if (!res.ok) return toast.error(res.error);
    setGroups(res.data);
    setArchivedIds(new Set());
  }

  async function toggle(id: string, archive: boolean) {
    const res = await setArchivedAction(id, archive);
    if (!res.ok) return toast.error(res.error);
    setArchivedIds((prev) => {
      const next = new Set(prev);
      if (archive) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  return (
    <Tool
      title="Find duplicates"
      description="Finds recipes with the same name. The oldest copy is marked “Original”. Archiving hides a copy from your library and planner without deleting it, and Undo brings it back."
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
              {archived.has(r.id) ? (
                <Button size="sm" variant="ghost" onClick={() => toggle(r.id, false)}>
                  Archived · Undo
                </Button>
              ) : (
                <Button size="sm" variant="outline" onClick={() => toggle(r.id, true)}>
                  Archive
                </Button>
              )}
            </li>
          ))}
        </ul>
      ))}
    </Tool>
  );
}
