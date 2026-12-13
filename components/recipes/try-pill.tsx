"use client";

import { useState, useTransition } from "react";
import { Bookmark } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { setRecipeWantToTryAction } from "@/app/(app)/recipes/[id]/actions";

/**
 * Puts a recipe on (or takes it off) the planner's "Want to try" list.
 * Stops the click from bubbling, so it can sit inside a card's link.
 */
export function TryPill({
  recipeId,
  initial,
  size = "sm",
}: {
  recipeId: string;
  initial: boolean;
  size?: "sm" | "md";
}) {
  const [on, setOn] = useState(initial);
  const [pending, start] = useTransition();

  function toggle(e: React.MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    const next = !on;
    setOn(next);
    start(async () => {
      const result = await setRecipeWantToTryAction(recipeId, next);
      if (!result.ok) {
        setOn(!next);
        toast.error(result.error);
        return;
      }
      toast.success(next ? "Added to Want to try on the planner" : "Removed from Want to try");
    });
  }

  return (
    <button
      type="button"
      onClick={toggle}
      disabled={pending}
      aria-pressed={on}
      title={on ? "On your Want to try list. Tap to remove." : "Add to Want to try on the planner"}
      className={cn(
        "flex items-center gap-1 rounded-full border font-medium leading-none transition-colors disabled:opacity-60",
        size === "sm" ? "px-2 py-0.5 text-[11px]" : "px-2.5 py-1 text-xs",
        on
          ? "border-primary bg-primary text-primary-foreground"
          : "border-primary bg-background text-primary hover:bg-primary/10",
      )}
    >
      <Bookmark className={cn(size === "sm" ? "h-3 w-3" : "h-3.5 w-3.5", on && "fill-current")} />
      Try
    </button>
  );
}
