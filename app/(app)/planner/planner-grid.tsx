"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useHouseholdRealtime } from "@/lib/realtime/use-household-realtime";
import { useDebouncedRouterRefresh } from "@/lib/realtime/use-debounced-refresh";
import {
  ArrowRight,
  Bookmark,
  ChefHat,
  ChevronLeft,
  ChevronRight,
  Copy,
  Heart,
  Plus,
  ShoppingBasket,
  Trash2,
  X,
} from "lucide-react";
import { format, parseISO } from "date-fns";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { MealSlot, Tables } from "@/types/database.types";
import type { RecipeListItem } from "@/lib/services/recipe-service";
import { coverObjectPositionStyle, resolveCoverImage } from "@/lib/recipes/cover-image";
import { formatMinutes } from "@/lib/utils";
import { useSignedImage } from "@/components/recipes/use-signed-image";
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
  useDroppable,
  useDraggable,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { CSS } from "@dnd-kit/utilities";
import {
  addEntryAction,
  generateShoppingListRangeAction,
  moveEntryAction,
  removeEntryAction,
} from "./actions";
import { AIChefDialog } from "./ai-chef-dialog";
import { setRecipeWantToTryAction } from "../recipes/[id]/actions";

/** Drag ids for "Want to try" cards, kept apart from planner entry ids. */
const TRY_PREFIX = "try:";

const SLOTS: { id: MealSlot; label: string }[] = [
  { id: "breakfast", label: "Breakfast" },
  { id: "lunch", label: "Lunch" },
  { id: "dinner", label: "Dinner" },
  { id: "snack", label: "Snack" },
];

type EntryWithRecipe = Tables<"planner_entries"> & {
  recipe: {
    id: string;
    title: string;
    cover_image_path: string | null;
    image_paths: string[] | null;
    cover_focal_x: number;
    cover_focal_y: number;
  } | null;
};

/** Nutrition fields the planner aggregates. Subset of recipes.nutrition JSONB. */
type DayMacros = {
  calories: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  fiber_g: number;
  /** True if at least one entry contributed any data — drives "show row" gating. */
  hasAny: boolean;
};

const EMPTY_MACROS: DayMacros = {
  calories: 0,
  protein_g: 0,
  carbs_g: 0,
  fat_g: 0,
  fiber_g: 0,
  hasAny: false,
};

/**
 * Roll up a day's macros across its planner entries.
 *
 * Stored `nutrition` is PER SERVING (median 411 kcal across recipes that
 * yield ~4), so a day's total is what one person eats: one serving of each
 * planned recipe, whatever `entry.servings` the household cooks. Scaling by
 * entry.servings / recipe.servings here undercounted every meal. Recipes
 * without `nutrition` are skipped — better to undercount than to show garbage.
 */
function computeDayMacros(
  dayEntries: EntryWithRecipe[],
  recipesById: Map<string, RecipeListItem>,
): DayMacros {
  const totals = { ...EMPTY_MACROS };
  for (const entry of dayEntries) {
    if (!entry.recipe_id) continue;
    const r = recipesById.get(entry.recipe_id);
    if (!r) continue;
    const n = (r.nutrition ?? {}) as Record<string, number | null | undefined>;
    if (typeof n.calories === "number") {
      totals.calories += n.calories;
      totals.hasAny = true;
    }
    if (typeof n.protein_g === "number") {
      totals.protein_g += n.protein_g;
      totals.hasAny = true;
    }
    if (typeof n.carbs_g === "number") {
      totals.carbs_g += n.carbs_g;
      totals.hasAny = true;
    }
    if (typeof n.fat_g === "number") {
      totals.fat_g += n.fat_g;
      totals.hasAny = true;
    }
    if (typeof n.fiber_g === "number") {
      totals.fiber_g += n.fiber_g;
      totals.hasAny = true;
    }
  }
  return totals;
}

// Realtime transport (ADR-0009): dual-run gate. When azure, the Supabase channel
// below is skipped and the Web PubSub hook drives updates via router.refresh().

export function PlannerGrid({
  householdId,
  weekStartIso,
  previousWeekIso,
  nextWeekIso,
  dates,
  initialEntries,
  recipes: recentRecipes,
  tryList,
}: {
  householdId: string;
  weekStartIso: string;
  previousWeekIso: string;
  nextWeekIso: string;
  dates: string[];
  initialEntries: unknown[];
  recipes: RecipeListItem[];
  /** Recipes on the household's "Want to try" list. */
  tryList: RecipeListItem[];
}) {
  const router = useRouter();
  // The picker loads the newest 200 recipes; fold in try-list recipes so an
  // older one can still be found and its nutrition counted.
  const recipes = useMemo(() => {
    const seen = new Set(recentRecipes.map((r) => r.id));
    return [...recentRecipes, ...tryList.filter((r) => !seen.has(r.id))];
  }, [recentRecipes, tryList]);
  const [tryItems, setTryItems] = useState(tryList);
  useEffect(() => setTryItems(tryList), [tryList]);
  const [activeTry, setActiveTry] = useState<RecipeListItem | null>(null);
  const [tryPickerOpen, setTryPickerOpen] = useState(false);
  const [entries, setEntries] = useState(initialEntries as EntryWithRecipe[]);
  const [pickerCell, setPickerCell] = useState<{ date: string; slot: MealSlot } | null>(null);
  const [pending, start] = useTransition();
  const [activeEntry, setActiveEntry] = useState<EntryWithRecipe | null>(null);
  const [pendingDrop, setPendingDrop] = useState<{
    entry: EntryWithRecipe;
    newDate: string;
    newSlot: MealSlot;
    newPosition: number;
  } | null>(null);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 8 } }),
  );

  function handleDragStart(event: DragStartEvent) {
    const id = String(event.active.id);
    if (id.startsWith(TRY_PREFIX)) {
      setActiveTry(tryItems.find((r) => r.id === id.slice(TRY_PREFIX.length)) ?? null);
      return;
    }
    const entry = entries.find((e) => e.id === event.active.id);
    setActiveEntry(entry ?? null);
  }

  function handleDragEnd(event: DragEndEvent) {
    setActiveEntry(null);
    setActiveTry(null);
    const { active, over } = event;
    if (!over || active.id === over.id) return;

    const rawId = String(over.id);
    const cellId = rawId.startsWith("mob:") ? rawId.slice(4) : rawId;
    const parts = cellId.split("|");
    if (parts.length !== 2) return;
    const [newDate, newSlot] = parts as [string, MealSlot];

    // A "Want to try" card dropped on a day: plan it there. It stays on the
    // try list until removed, so it can be planned again or kept as a reminder.
    const activeId = String(active.id);
    if (activeId.startsWith(TRY_PREFIX)) {
      addToCell({ date: newDate, slot: newSlot }, activeId.slice(TRY_PREFIX.length), null);
      return;
    }

    const entry = entries.find((e) => e.id === active.id);
    if (!entry) return;
    if (entry.date === newDate && entry.slot === newSlot) return;

    const newPosition = entries.filter((e) => e.date === newDate && e.slot === newSlot).length;
    // Show Copy / Move dialog instead of immediately acting.
    setPendingDrop({ entry, newDate, newSlot, newPosition });
  }

  function confirmMove() {
    if (!pendingDrop) return;
    const { entry, newDate, newSlot, newPosition } = pendingDrop;
    setPendingDrop(null);
    // Optimistic update
    setEntries((prev) =>
      prev.map((e) =>
        e.id === entry.id
          ? { ...e, date: newDate, slot: newSlot as MealSlot, position: newPosition }
          : e,
      ),
    );
    start(async () => {
      const result = await moveEntryAction({
        entryId: entry.id,
        date: newDate,
        slot: newSlot,
        position: newPosition,
      });
      if (!result.ok) {
        setEntries((prev) =>
          prev.map((e) =>
            e.id === entry.id
              ? { ...e, date: entry.date, slot: entry.slot, position: entry.position }
              : e,
          ),
        );
        toast.error("Couldn't move meal");
      }
    });
  }

  function confirmCopy() {
    if (!pendingDrop) return;
    const { entry, newDate, newSlot } = pendingDrop;
    setPendingDrop(null);
    start(async () => {
      const result = await addEntryAction({
        householdId,
        date: newDate,
        slot: newSlot,
        recipeId: entry.recipe_id ?? null,
        customTitle: entry.custom_title ?? null,
      });
      if (!result.ok) {
        toast.error("Couldn't copy meal");
        return;
      }
      // Do NOT manually update state here — the realtime INSERT subscription
      // already handles it with dedup. Adding it here too causes a duplicate
      // when realtime fires before this callback completes.
    });
  }

  // Realtime sync
  // Azure realtime (ADR-0009): events carry ids only, so on a planner change we
  // refetch (router.refresh re-runs the server component) instead of applying a
  // row delta. Debounced so a copy/move burst collapses into one round-trip.
  const debouncedRefresh = useDebouncedRouterRefresh();
  useHouseholdRealtime((e) => {
    if (e.type === "planner.changed") debouncedRefresh();
  });
  useEffect(() => {
    // Sync the refreshed server data into local state.
    setEntries(initialEntries as EntryWithRecipe[]);
  }, [initialEntries]);

  const grouped = useMemo(() => {
    const map = new Map<string, EntryWithRecipe[]>();
    for (const entry of entries) {
      const key = `${entry.date}|${entry.slot}`;
      const arr = map.get(key) ?? [];
      arr.push(entry);
      map.set(key, arr);
    }
    return map;
  }, [entries]);

  // Indexed lookup: recipe id → full RecipeListItem (with nutrition + servings).
  // Built once per `recipes` prop change; used by the per-day macro rollup.
  const recipesById = useMemo(() => new Map(recipes.map((r) => [r.id, r])), [recipes]);

  // Per-day totals. Computed eagerly so the totals-row can be hidden when
  // every day is empty (no nutrition data at all).
  const dailyMacros = useMemo(() => {
    return dates.map((d) => {
      const entriesForDay = entries.filter((e) => e.date === d);
      return computeDayMacros(entriesForDay, recipesById);
    });
  }, [dates, entries, recipesById]);

  const showMacrosRow = dailyMacros.some((m) => m.hasAny);

  function handleAdd(recipeId: string | null, customTitle: string | null) {
    if (!pickerCell) return;
    const cell = pickerCell;
    setPickerCell(null);
    addToCell(cell, recipeId, customTitle);
  }

  function addToCell(
    cell: { date: string; slot: MealSlot },
    recipeId: string | null,
    customTitle: string | null,
  ) {
    start(async () => {
      const result = await addEntryAction({
        householdId,
        date: cell.date,
        slot: cell.slot,
        recipeId,
        customTitle,
      });
      if (!result.ok) {
        toast.error(result.error ?? "Failed to add");
        return;
      }
      // Splice the server-confirmed row into local state immediately. The
      // realtime subscription will also receive this event but our `setEntries`
      // dedupes by id, so it's a no-op.
      // Cast through unknown: PostgREST's embedded-select types are an opaque
      // SelectQueryError generic, but the runtime shape matches EntryWithRecipe.
      const entry = result.entry as unknown as EntryWithRecipe;
      setEntries((prev) => {
        if (prev.some((e) => e.id === entry.id)) return prev;
        return [...prev, entry];
      });
    });
  }

  function setOnTryList(recipe: RecipeListItem, on: boolean) {
    const before = tryItems;
    setTryItems((prev) =>
      on
        ? [{ ...recipe, want_to_try: true }, ...prev.filter((r) => r.id !== recipe.id)]
        : prev.filter((r) => r.id !== recipe.id),
    );
    start(async () => {
      const result = await setRecipeWantToTryAction(recipe.id, on);
      if (!result.ok) {
        setTryItems(before);
        toast.error(result.error);
      }
    });
  }

  async function handleRemove(entryId: string) {
    setEntries((prev) => prev.filter((e) => e.id !== entryId));
    const result = await removeEntryAction(entryId);
    if (!result.ok) {
      toast.error("Could not remove entry");
      router.refresh();
    }
  }

  const [aiChefOpen, setAiChefOpen] = useState(false);
  const [shoppingDialogOpen, setShoppingDialogOpen] = useState(false);
  // Don't compute "today" at render time — it'd produce different values on
  // the server vs client and trigger a hydration mismatch. Initialise on
  // first dialog open instead (see openShoppingDialog below).
  const [listStart, setListStart] = useState<string>("");
  // Same reason, for highlighting today's column: resolve it after mount so the
  // server-rendered markup and the first client render agree. Null until then,
  // so nothing is highlighted for one frame rather than the wrong day.
  // en-CA formats as YYYY-MM-DD in *local* time, matching `dates` — unlike
  // toISOString(), which is UTC and lands on the wrong day for UTC+10/11.
  const [todayIso, setTodayIso] = useState<string | null>(null);
  useEffect(() => {
    setTodayIso(new Date().toLocaleDateString("en-CA"));
  }, []);
  const [listDays, setListDays] = useState<number>(7);

  async function generateShopping() {
    const result = await generateShoppingListRangeAction({
      householdId,
      startDateIso: listStart,
      numDays: listDays,
    });
    if (!result.ok) {
      toast.error(result.error ?? "Failed to generate");
      return;
    }
    setShoppingDialogOpen(false);
    if (result.itemCount === 0) {
      // Empty list usually means nothing was planned in the chosen range —
      // tell the user instead of silently navigating to an empty shopping
      // page that looks like the action did nothing.
      toast.warning("No ingredients to add — your planner has no recipes in that date range.");
      return;
    }
    toast.success(
      `Shopping list created with ${result.itemCount} ${result.itemCount === 1 ? "item" : "items"}`,
    );
    router.push("/shopping");
  }

  return (
    <div className="container space-y-4 py-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold">Weekly planner</h1>
          <p className="text-sm text-muted-foreground">
            Week of {format(parseISO(weekStartIso), "MMM d")}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="icon" asChild>
            <Link href={`/planner?week=${previousWeekIso}`} aria-label="Previous week">
              <ChevronLeft className="h-4 w-4" />
            </Link>
          </Button>
          <Button variant="outline" size="icon" asChild>
            <Link href={`/planner?week=${nextWeekIso}`} aria-label="Next week">
              <ChevronRight className="h-4 w-4" />
            </Link>
          </Button>
          {/* Icon-only on mobile, full label on sm+ */}
          <Button
            variant="outline"
            size="icon"
            className="sm:hidden"
            aria-label="Ask AI Chef"
            onClick={() => setAiChefOpen(true)}
          >
            <ChefHat className="h-4 w-4" />
          </Button>
          <Button variant="outline" className="hidden sm:flex" onClick={() => setAiChefOpen(true)}>
            <ChefHat className="mr-2 h-4 w-4" /> Ask AI Chef
          </Button>
          <Button
            size="icon"
            className="sm:hidden"
            aria-label="Build shopping list"
            onClick={() => {
              if (!listStart) setListStart(new Date().toISOString().slice(0, 10));
              setShoppingDialogOpen(true);
            }}
          >
            <ShoppingBasket className="h-4 w-4" />
          </Button>
          <Button
            className="hidden sm:flex"
            onClick={() => {
              if (!listStart) setListStart(new Date().toISOString().slice(0, 10));
              setShoppingDialogOpen(true);
            }}
          >
            <ShoppingBasket className="mr-2 h-4 w-4" /> Build shopping list
          </Button>
        </div>
      </div>

      <DndContext sensors={sensors} onDragStart={handleDragStart} onDragEnd={handleDragEnd}>
        <WantToTryRow
          items={tryItems}
          activeId={activeTry?.id ?? null}
          onAdd={() => setTryPickerOpen(true)}
          onRemove={(r) => setOnTryList(r, false)}
        />

        {/* Mobile: days as rows, slots as columns */}
        <div className="md:hidden" data-testid="planner-grid-mobile">
          {/* Slot column headers */}
          <div className="mb-1 grid grid-cols-[3rem_repeat(4,1fr)] gap-1">
            <div />
            {SLOTS.map((slot) => (
              <div
                key={slot.id}
                className="text-center text-[10px] font-semibold uppercase tracking-wide text-muted-foreground"
              >
                {slot.label}
              </div>
            ))}
          </div>

          {/* Day rows */}
          <div className="space-y-1">
            {dates.map((d, idx) => {
              const dayMacros = dailyMacros[idx];
              return (
                <div key={d} className="grid grid-cols-[3rem_repeat(4,1fr)] gap-1">
                  {/* Day label */}
                  <div className="flex flex-col items-center justify-start pt-1.5">
                    <span
                      className={`text-[10px] font-medium uppercase leading-tight ${
                        d === todayIso ? "text-primary" : "text-muted-foreground"
                      }`}
                    >
                      {format(parseISO(d), "EEE")}
                    </span>
                    <span
                      className={
                        d === todayIso
                          ? "flex h-6 w-6 items-center justify-center rounded-full bg-primary font-display text-sm font-semibold leading-none text-primary-foreground"
                          : "font-display text-sm font-semibold leading-tight"
                      }
                      aria-current={d === todayIso ? "date" : undefined}
                    >
                      {format(parseISO(d), "d")}
                    </span>
                    {showMacrosRow && dayMacros?.hasAny ? (
                      <span className="mt-0.5 text-[9px] tabular-nums text-muted-foreground">
                        {Math.round(dayMacros.calories)}
                      </span>
                    ) : null}
                  </div>

                  {/* Slot cells */}
                  {SLOTS.map((slot) => {
                    const cellEntries = grouped.get(`${d}|${slot.id}`) ?? [];
                    return (
                      <MobileDroppableSlot
                        key={slot.id}
                        id={`mob:${d}|${slot.id}`}
                        isToday={d === todayIso}
                      >
                        {cellEntries.map((entry) => (
                          <DraggableEntry
                            key={entry.id}
                            entry={entry}
                            onRemove={() => handleRemove(entry.id)}
                            isDragging={activeEntry?.id === entry.id}
                          />
                        ))}
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 w-full p-0 text-muted-foreground"
                          onClick={() => setPickerCell({ date: d, slot: slot.id })}
                          aria-label={`Add ${slot.label}`}
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </Button>
                      </MobileDroppableSlot>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>

        {/* Desktop: horizontal grid */}
        <div className="hidden overflow-x-auto md:block" data-testid="planner-grid-desktop">
          <div className="grid min-w-[640px] grid-cols-[72px_repeat(7,1fr)] gap-1.5">
            <div />
            {dates.map((d) => (
              <div
                key={d}
                className={`rounded-md px-2 text-xs font-medium uppercase tracking-wide ${
                  d === todayIso ? "bg-primary/10 text-primary" : "text-muted-foreground"
                }`}
                aria-current={d === todayIso ? "date" : undefined}
              >
                <div>{format(parseISO(d), "EEE")}</div>
                <div
                  className={`font-display text-base font-semibold ${
                    d === todayIso ? "text-primary" : "text-foreground"
                  }`}
                >
                  {format(parseISO(d), "d")}
                </div>
              </div>
            ))}

            {SLOTS.map((slot) => (
              <div key={slot.id} className="contents">
                <div className="flex items-start pt-2 text-sm font-medium text-muted-foreground">
                  {slot.label}
                </div>
                {dates.map((d) => {
                  const cellEntries = grouped.get(`${d}|${slot.id}`) ?? [];
                  return (
                    <DroppableCell
                      key={`${d}-${slot.id}`}
                      id={`${d}|${slot.id}`}
                      isToday={d === todayIso}
                    >
                      {cellEntries.map((entry) => (
                        <DraggableEntry
                          key={entry.id}
                          entry={entry}
                          onRemove={() => handleRemove(entry.id)}
                          isDragging={activeEntry?.id === entry.id}
                        />
                      ))}
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 w-full justify-start text-muted-foreground"
                        onClick={() => setPickerCell({ date: d, slot: slot.id })}
                      >
                        <Plus className="mr-1 h-3.5 w-3.5" />
                        Add
                      </Button>
                    </DroppableCell>
                  );
                })}
              </div>
            ))}

            {showMacrosRow ? (
              <div className="contents">
                <div className="flex items-start pt-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  Day total
                </div>
                {dates.map((d, idx) => (
                  <DayMacrosCell key={`totals-${d}`} macros={dailyMacros[idx]!} />
                ))}
              </div>
            ) : null}
          </div>
        </div>

        <DragOverlay dropAnimation={null}>
          {activeEntry ? <PlannerEntryTile entry={activeEntry} isDragOverlay /> : null}
          {activeTry ? <TryCard recipe={activeTry} isDragOverlay /> : null}
        </DragOverlay>
      </DndContext>

      <AIChefDialog
        householdId={householdId}
        weekStartIso={weekStartIso}
        recipes={recipes}
        open={aiChefOpen}
        onOpenChange={setAiChefOpen}
        // Inserts already flow in via realtime; we don't need to refetch.
        onApplied={() => {}}
      />

      {/* Copy / Move dialog — shown after a drag-and-drop */}
      <Dialog open={!!pendingDrop} onOpenChange={(open) => !open && setPendingDrop(null)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Copy or move?</DialogTitle>
            <DialogDescription>
              {pendingDrop ? (
                <>
                  <span className="font-medium text-foreground">
                    {pendingDrop.entry.recipe?.title ?? pendingDrop.entry.custom_title ?? "Meal"}
                  </span>
                  {" → "}
                  {format(parseISO(pendingDrop.newDate), "EEE d MMM")} · {pendingDrop.newSlot}
                </>
              ) : null}
            </DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-3 pt-2">
            <Button
              variant="outline"
              className="h-auto flex-col gap-1.5 px-4 py-4"
              onClick={confirmCopy}
            >
              <Copy className="h-5 w-5" aria-hidden />
              <span className="font-medium">Copy</span>
              <span className="text-[10px] text-muted-foreground">Keep original</span>
            </Button>
            <Button className="h-auto flex-col gap-1.5 px-4 py-4" onClick={confirmMove}>
              <ArrowRight className="h-5 w-5" aria-hidden />
              <span className="font-medium">Move</span>
              <span className="text-[10px] opacity-70">Remove original</span>
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={!!pickerCell} onOpenChange={(open) => !open && setPickerCell(null)}>
        <DialogContent className="flex max-h-[85vh] flex-col">
          <DialogHeader className="shrink-0">
            <DialogTitle>Add a meal</DialogTitle>
            <DialogDescription>
              {pickerCell
                ? `${format(parseISO(pickerCell.date), "EEE, MMM d")} · ${pickerCell.slot}`
                : ""}
            </DialogDescription>
          </DialogHeader>
          <RecipePicker
            recipes={recipes}
            onPick={handleAdd}
            pending={pending}
            slot={pickerCell?.slot}
          />
        </DialogContent>
      </Dialog>

      <Dialog open={tryPickerOpen} onOpenChange={setTryPickerOpen}>
        <DialogContent className="flex max-h-[85vh] flex-col">
          <DialogHeader className="shrink-0">
            <DialogTitle>Add to Want to try</DialogTitle>
            <DialogDescription>
              Recipes you&apos;d like to cook soon. They wait here until you drag them onto a day.
            </DialogDescription>
          </DialogHeader>
          <RecipePicker
            recipes={recipes.filter((r) => !tryItems.some((t) => t.id === r.id))}
            onPick={(recipeId) => {
              const recipe = recipes.find((r) => r.id === recipeId);
              if (!recipe) return;
              setTryPickerOpen(false);
              setOnTryList(recipe, true);
              toast.success(`Added ${recipe.title} to Want to try`);
            }}
            pending={pending}
            noQuickAdd
          />
        </DialogContent>
      </Dialog>

      <Dialog
        open={shoppingDialogOpen}
        onOpenChange={(next) => {
          if (next && !listStart) {
            setListStart(new Date().toISOString().slice(0, 10));
          }
          setShoppingDialogOpen(next);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Build a shopping list</DialogTitle>
            <DialogDescription>
              Aggregates ingredients across all recipes planned in this date range.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <label className="text-sm font-medium">Start date</label>
              <Input type="date" value={listStart} onChange={(e) => setListStart(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium">Number of days</label>
              <div className="flex flex-wrap gap-2">
                {[1, 3, 5, 7, 14].map((n) => (
                  <Button
                    key={n}
                    type="button"
                    size="sm"
                    variant={listDays === n ? "default" : "outline"}
                    onClick={() => setListDays(n)}
                  >
                    {n} {n === 1 ? "day" : "days"}
                  </Button>
                ))}
                <Input
                  type="number"
                  min={1}
                  max={31}
                  value={listDays}
                  onChange={(e) =>
                    setListDays(Math.max(1, Math.min(31, Number(e.target.value) || 1)))
                  }
                  className="w-24"
                />
              </div>
            </div>
            {listStart ? (
              <p className="text-xs text-muted-foreground">
                Pulls planner entries from{" "}
                <span className="font-medium">{format(parseISO(listStart), "EEE, MMM d")}</span>{" "}
                through{" "}
                <span className="font-medium">
                  {format(
                    new Date(parseISO(listStart).getTime() + (listDays - 1) * 86400000),
                    "EEE, MMM d",
                  )}
                </span>
                .
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShoppingDialogOpen(false)}>
              Cancel
            </Button>
            <Button onClick={generateShopping}>
              <ShoppingBasket className="mr-2 h-4 w-4" /> Build list
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ── Drag & Drop wrappers ─────────────────────────────────────────────────────

// Today's slots carry a primary-coloured border so the current day reads at a
// glance in every meal row, not just in its column header.
/**
 * The household's "Want to try" list: recipes to cook soon that aren't on a
 * day yet. Drag a card onto a day to plan it; the x takes it off the list.
 */
function WantToTryRow({
  items,
  activeId,
  onAdd,
  onRemove,
}: {
  items: RecipeListItem[];
  activeId: string | null;
  onAdd: () => void;
  onRemove: (recipe: RecipeListItem) => void;
}) {
  return (
    <section
      aria-labelledby="want-to-try-heading"
      className="mb-4 rounded-lg border bg-muted/20 p-2"
    >
      <div className="mb-1.5 flex items-center justify-between gap-2 px-1">
        <h2 id="want-to-try-heading" className="flex items-center gap-1.5 text-sm font-semibold">
          <Bookmark className="h-4 w-4" aria-hidden />
          Want to try
          {items.length > 0 ? (
            <span className="font-normal text-muted-foreground">· {items.length}</span>
          ) : null}
        </h2>
        <Button type="button" variant="ghost" size="sm" className="h-7" onClick={onAdd}>
          <Plus className="mr-1 h-3.5 w-3.5" /> Add
        </Button>
      </div>
      {items.length === 0 ? (
        <p className="px-1 pb-1 text-xs text-muted-foreground">
          Save recipes you&apos;d like to cook here, then drag one onto a day when you&apos;re
          ready.
        </p>
      ) : (
        <>
          <div className="flex gap-2 overflow-x-auto pb-1">
            {items.map((r) => (
              <DraggableTryCard
                key={r.id}
                recipe={r}
                isDragging={activeId === r.id}
                onRemove={() => onRemove(r)}
              />
            ))}
          </div>
          <p className="px-1 pt-0.5 text-[11px] text-muted-foreground">
            Drag a recipe onto a day to plan it.
          </p>
        </>
      )}
    </section>
  );
}

function DraggableTryCard({
  recipe,
  isDragging,
  onRemove,
}: {
  recipe: RecipeListItem;
  isDragging: boolean;
  onRemove: () => void;
}) {
  // No transform: the DragOverlay shows the moving copy, so the card stays put
  // (and the scrolling row doesn't clip it).
  const { attributes, listeners, setNodeRef } = useDraggable({ id: `${TRY_PREFIX}${recipe.id}` });
  return (
    <div
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      className={cn("w-28 shrink-0 touch-none", isDragging && "opacity-30")}
    >
      <TryCard recipe={recipe} onRemove={onRemove} />
    </div>
  );
}

function TryCard({
  recipe,
  onRemove,
  isDragOverlay,
}: {
  recipe: RecipeListItem;
  onRemove?: () => void;
  isDragOverlay?: boolean;
}) {
  const coverRef = resolveCoverImage(recipe);
  const cover = useSignedImage(coverRef?.path ?? null, coverRef?.bucket ?? "recipe-uploads", {
    width: 320,
    quality: 75,
  });
  return (
    <div
      title={recipe.title}
      className={cn(
        "group relative h-20 w-28 overflow-hidden rounded-md border bg-muted",
        isDragOverlay && "rotate-1 opacity-90 shadow-lg",
      )}
    >
      {!isDragOverlay ? (
        <Link
          href={`/recipes/${recipe.id}`}
          className="absolute inset-0 z-0"
          aria-label={recipe.title}
        />
      ) : null}
      {cover ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={cover}
          alt=""
          loading="lazy"
          style={coverObjectPositionStyle(recipe)}
          className="h-full w-full object-cover"
        />
      ) : (
        <div className="flex h-full w-full items-center justify-center text-xl">🍽️</div>
      )}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 to-transparent px-1.5 pb-1 pt-4">
        <p className="line-clamp-2 text-[10px] font-medium leading-tight text-white">
          {recipe.title}
        </p>
      </div>
      {!isDragOverlay && onRemove ? (
        <button
          type="button"
          className="absolute right-0.5 top-0.5 z-10 flex h-6 w-6 items-center justify-center rounded-full bg-black/55 text-white"
          onClick={onRemove}
          aria-label={`Remove ${recipe.title} from Want to try`}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      ) : null}
    </div>
  );
}

function DroppableCell({
  id,
  isToday,
  children,
}: {
  id: string;
  isToday?: boolean;
  children: React.ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({ id });
  return (
    <Card
      ref={setNodeRef}
      className={cn(
        "min-h-[72px] transition-colors",
        isToday && "border-primary/70 ring-1 ring-primary/20",
        isOver && "border-primary/60 bg-primary/5",
      )}
    >
      <CardContent className="flex flex-col gap-1 p-1.5">{children}</CardContent>
    </Card>
  );
}

function MobileDroppableSlot({
  id,
  isToday,
  children,
}: {
  id: string;
  isToday?: boolean;
  children?: React.ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({ id });
  return (
    <div
      ref={setNodeRef}
      className={cn(
        "min-h-[3rem] space-y-0.5 rounded-md border border-transparent transition-colors",
        isToday && "border-primary/70",
        isOver && "bg-primary/5",
      )}
    >
      {children}
    </div>
  );
}

function DraggableEntry({
  entry,
  onRemove,
  isDragging,
}: {
  entry: EntryWithRecipe;
  onRemove: () => void;
  isDragging: boolean;
}) {
  const { attributes, listeners, setNodeRef, transform } = useDraggable({ id: entry.id });
  const style = transform ? { transform: CSS.Translate.toString(transform) } : undefined;
  return (
    <div
      ref={setNodeRef}
      style={style}
      {...attributes}
      {...listeners}
      className={cn("touch-none", isDragging && "opacity-30")}
    >
      <PlannerEntryTile entry={entry} onRemove={onRemove} />
    </div>
  );
}

function PlannerEntryTile({
  entry,
  onRemove,
  isDragOverlay,
}: {
  entry: EntryWithRecipe;
  onRemove?: () => void;
  isDragOverlay?: boolean;
}) {
  const title = entry.recipe?.title ?? entry.custom_title ?? "Meal";
  const coverRef = entry.recipe ? resolveCoverImage(entry.recipe) : null;
  // Planner entry: width-only transform (server doesn't crop) so the
  // browser's `object-fit: cover` + `object-position` can apply the
  // recipe's focal point to the 36px-square slot. 128px wide covers
  // retina + the focal-driven crop overhead without extra bytes.
  const cover = useSignedImage(coverRef?.path ?? null, coverRef?.bucket ?? "recipe-uploads", {
    width: 640,
    quality: 75,
  });
  const focalStyle = entry.recipe ? coverObjectPositionStyle(entry.recipe) : undefined;

  const wrapClass = cn("w-full", isDragOverlay && "rotate-1 opacity-90 shadow-lg");

  return (
    <div
      title={title}
      className={cn(wrapClass, "group relative h-16 overflow-hidden rounded-md border bg-muted")}
    >
      {/* Overlay link — navigates to recipe, sits beneath remove button */}
      {entry.recipe && !isDragOverlay ? (
        <Link
          href={`/recipes/${entry.recipe.id}`}
          className="absolute inset-0 z-0"
          aria-label={title}
        />
      ) : null}

      {/* Cover image or placeholder */}
      {cover ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={cover} alt="" style={focalStyle} className="h-full w-full object-cover" />
      ) : (
        <div className="flex h-full w-full items-center justify-center text-xl">🍽️</div>
      )}

      {/* Title overlay — truncated by default, full on hover */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 to-transparent px-1.5 pb-1 pt-4">
        <p className="truncate text-[10px] font-medium leading-tight text-white group-hover:overflow-visible group-hover:whitespace-normal">
          {title}
        </p>
      </div>

      {/* Remove button — above the link via z-10 */}
      {!isDragOverlay && onRemove && (
        <button
          type="button"
          className="absolute right-0.5 top-0.5 z-10 flex h-5 w-5 items-center justify-center rounded-full bg-black/50 opacity-0 transition-opacity group-hover:opacity-100"
          onClick={onRemove}
          aria-label="Remove"
        >
          <Trash2 className="h-3 w-3 text-white" />
        </button>
      )}
    </div>
  );
}

/**
 * Per-day macro summary card. UX-first redesign:
 *   - Calories as the headline (largest, boldest — what users glance at first)
 *   - Each macro on its own row with: colored dot + plain-language label +
 *     right-aligned grams. Dots let users scan a single nutrient across the
 *     week without re-reading labels.
 *   - Colors loosely map to mental associations (protein/red-meat,
 *     carbs/water, fat/butter, fiber/greens) and are also distinct enough
 *     that the row labels alone work for color-blind viewers.
 *   - Tabular-nums on the value column so grams stack vertically across
 *     days for instant cross-day comparison.
 */
function DayMacrosCell({ macros }: { macros: DayMacros }) {
  if (!macros.hasAny) {
    return (
      <Card className="min-h-[64px] bg-muted/30">
        <CardContent className="flex h-full items-center justify-center p-2 text-[11px] text-muted-foreground">
          —
        </CardContent>
      </Card>
    );
  }
  return (
    <Card className="bg-muted/30">
      <CardContent className="space-y-2 p-2.5">
        {/* Headline: calories. Display font, bold, baseline-aligned with a
            small caps "Calories" label so the unit stays explicit without
            stealing visual weight. */}
        <div className="flex items-baseline justify-between gap-1.5 border-b border-border/40 pb-1.5">
          <span className="font-display text-lg font-bold tabular-nums leading-none text-foreground">
            {Math.round(macros.calories).toLocaleString()}
          </span>
          <span className="text-[9px] font-medium uppercase tracking-wider text-muted-foreground">
            Calories
          </span>
        </div>
        {/* Macro rows. Order is calories-adjacent → most-tracked → fiber.
            Fiber is conditional because import pipelines often miss it and
            an empty fiber row reads as broken data, not as zero fiber. */}
        <div className="space-y-1 text-[11px] leading-none">
          <MacroRow color="rose" label="Protein" grams={macros.protein_g} />
          <MacroRow color="sky" label="Carbs" grams={macros.carbs_g} />
          <MacroRow color="amber" label="Fat" grams={macros.fat_g} />
          {macros.fiber_g > 0 ? (
            <MacroRow color="emerald" label="Fiber" grams={macros.fiber_g} />
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}

function MacroRow({
  color,
  label,
  grams,
}: {
  color: "rose" | "sky" | "amber" | "emerald";
  label: string;
  grams: number;
}) {
  // Static class strings (Tailwind JIT scans literal strings — building these
  // dynamically with template literals would silently produce no styles).
  const dotClass = {
    rose: "bg-rose-500",
    sky: "bg-sky-500",
    amber: "bg-amber-500",
    emerald: "bg-emerald-500",
  }[color];
  return (
    <div className="flex items-center gap-1.5">
      <span className={cn("h-2 w-2 shrink-0 rounded-full", dotClass)} aria-hidden="true" />
      <span className="text-muted-foreground">{label}</span>
      <span className="ml-auto font-medium tabular-nums text-foreground">{Math.round(grams)}g</span>
    </div>
  );
}

/** One row in the picker: thumbnail, title, meta, and a + button. */
function PickerRow({
  recipe,
  disabled,
  onPick,
}: {
  recipe: RecipeListItem;
  disabled: boolean;
  onPick: () => void;
}) {
  const coverRef = resolveCoverImage(recipe);
  const cover = useSignedImage(coverRef?.path ?? null, coverRef?.bucket ?? "recipe-uploads", {
    width: 96,
    resize: "cover",
    quality: 70,
  });
  const totalMin = (recipe.prep_time_min ?? 0) + (recipe.cook_time_min ?? 0);

  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onPick}
      className="group flex w-full items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-accent disabled:opacity-50"
    >
      <div className="h-11 w-11 shrink-0 overflow-hidden rounded-md bg-muted">
        {cover ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={cover}
            alt=""
            loading="lazy"
            style={coverObjectPositionStyle(recipe)}
            className="h-full w-full object-cover"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-lg">🍽️</div>
        )}
      </div>

      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium">{recipe.title}</div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          {totalMin > 0 ? <span>{formatMinutes(totalMin)}</span> : null}
          {recipe.meal_types[0] ? <span className="capitalize">{recipe.meal_types[0]}</span> : null}
          {recipe.is_favorite ? <Heart className="h-3 w-3 fill-current text-red-500" /> : null}
        </div>
      </div>

      {/* Affordance only — the whole row is the button, so this must not be a
          nested <button> (invalid HTML and a second tab stop). */}
      <span
        aria-hidden
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border bg-background text-muted-foreground transition-colors group-hover:border-primary group-hover:bg-primary group-hover:text-primary-foreground"
      >
        <Plus className="h-4 w-4" />
      </span>
    </button>
  );
}

function RecipePicker({
  recipes,
  onPick,
  pending,
  slot,
  noQuickAdd,
}: {
  recipes: RecipeListItem[];
  onPick: (recipeId: string | null, customTitle: string | null) => void;
  pending: boolean;
  /** The slot being filled — seeds the meal-type filter. */
  slot?: MealSlot;
  /** Hide the one-off "Leftovers" box (adding to Want to try needs a recipe). */
  noQuickAdd?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [custom, setCustom] = useState("");
  // Default the filter to the slot the user clicked: opening "dinner" should
  // show dinners first, not all 180 recipes. "all" is one click away.
  const [mealFilter, setMealFilter] = useState<string>(slot ?? "all");
  const [favOnly, setFavOnly] = useState(false);
  const [tryOnly, setTryOnly] = useState(false);
  const hasTry = recipes.some((r) => r.want_to_try);

  const filtered = recipes.filter((r) => {
    if (query && !r.title.toLowerCase().includes(query.toLowerCase())) return false;
    if (favOnly && !r.is_favorite) return false;
    if (tryOnly && !r.want_to_try) return false;
    if (mealFilter !== "all" && !r.meal_types.includes(mealFilter)) return false;
    return true;
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
      <Input
        placeholder="Search your recipes..."
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        className="shrink-0"
      />

      {/* Quick-add sits directly under the search: typing a one-off like
          "Leftovers" is a common reason for opening this dialog, and it used
          to be buried below a long scrolling list. */}
      <div className={cn("flex shrink-0 gap-2", noQuickAdd && "hidden")}>
        <Input
          placeholder="Or quick-add, e.g. Leftovers"
          value={custom}
          onChange={(e) => setCustom(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && custom.trim() && !pending) {
              e.preventDefault();
              onPick(null, custom.trim());
            }
          }}
        />
        <Button
          type="button"
          size="icon"
          aria-label="Quick-add this meal"
          disabled={!custom.trim() || pending}
          onClick={() => onPick(null, custom.trim())}
        >
          <Plus className="h-4 w-4" />
        </Button>
      </div>

      {/* Filters */}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        {["all", ...SLOTS.map((sl) => sl.id)].map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => setMealFilter(m)}
            className={`rounded-full border px-2.5 py-0.5 text-xs capitalize transition-colors ${
              mealFilter === m
                ? "border-primary bg-primary text-primary-foreground"
                : "bg-background hover:bg-accent"
            }`}
          >
            {m}
          </button>
        ))}
        <button
          type="button"
          onClick={() => setFavOnly((v) => !v)}
          aria-pressed={favOnly}
          className={`flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
            favOnly
              ? "border-primary bg-primary text-primary-foreground"
              : "bg-background hover:bg-accent"
          }`}
        >
          <Heart className={`h-3 w-3 ${favOnly ? "fill-current" : ""}`} />
          Favourites
        </button>
        {hasTry ? (
          <button
            type="button"
            onClick={() => setTryOnly((v) => !v)}
            aria-pressed={tryOnly}
            className={`flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
              tryOnly
                ? "border-primary bg-primary text-primary-foreground"
                : "bg-background hover:bg-accent"
            }`}
          >
            <Bookmark className={`h-3 w-3 ${tryOnly ? "fill-current" : ""}`} />
            Want to try
          </button>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto rounded-md border p-1">
        {filtered.length === 0 ? (
          <div className="p-4 text-sm text-muted-foreground">
            No recipes match.{" "}
            {mealFilter !== "all" || favOnly || tryOnly ? (
              <button
                type="button"
                className="font-medium text-primary underline"
                onClick={() => {
                  setMealFilter("all");
                  setFavOnly(false);
                  setTryOnly(false);
                }}
              >
                Clear filters
              </button>
            ) : null}
          </div>
        ) : (
          filtered.map((r) => (
            <PickerRow key={r.id} recipe={r} disabled={pending} onPick={() => onPick(r.id, null)} />
          ))
        )}
      </div>
    </div>
  );
}
