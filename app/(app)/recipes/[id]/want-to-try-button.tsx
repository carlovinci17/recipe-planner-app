"use client";

import { useState, useTransition } from "react";
import { Bookmark } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { setRecipeWantToTryAction } from "./actions";

/** Puts the recipe on (or takes it off) the planner's "Want to try" list. */
export function WantToTryButton({ recipeId, initial }: { recipeId: string; initial: boolean }) {
  const [on, setOn] = useState(initial);
  const [pending, start] = useTransition();
  return (
    <Button
      variant={on ? "default" : "outline"}
      disabled={pending}
      aria-pressed={on}
      onClick={() =>
        start(async () => {
          const next = !on;
          setOn(next);
          const result = await setRecipeWantToTryAction(recipeId, next);
          if (!result.ok) {
            setOn(!next);
            toast.error(result.error);
            return;
          }
          toast.success(next ? "Added to Want to try on the planner" : "Removed from Want to try");
        })
      }
    >
      <Bookmark className={`mr-2 h-4 w-4 ${on ? "fill-current" : ""}`} />
      {on ? "On try list" : "Want to try"}
    </Button>
  );
}
