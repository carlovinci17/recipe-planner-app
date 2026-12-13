"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Crop, ImageIcon, Star, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useSignedImage } from "@/components/recipes/use-signed-image";
import { cn } from "@/lib/utils";
import { listCoverSources, type CoverImageRef } from "@/lib/recipes/cover-image";
import { makeRecipeCoverAction, removeImportPageAction } from "@/app/(app)/recipes/[id]/actions";
import { CoverCropTool, type PendingCropSave } from "./cover-crop-tool";

/**
 * Choose and crop a recipe's cover from the images the recipe itself has: its
 * photos and the page kept from its import. Works the same for every recipe —
 * imported, typed in, or with the import cleared from Recent imports.
 *
 *   Crop         → the cropped part becomes a new photo and the cover; the
 *                  image it came from stays on the recipe.
 *   Use as cover → that image becomes the cover as it is.
 *
 * Lives only in Edit (and the review screen, which is the same form): that is
 * the one place a recipe's cover is changed.
 */
export function CoverEditor({
  recipe,
  registerPendingSave,
}: {
  recipe: {
    id: string;
    image_paths: string[] | null;
    cover_image_path: string | null;
    import_page_paths?: string[] | null;
    /** What each image shows, from Admin → Scan images (may be missing). */
    image_labels?: unknown;
  };
  /** See CoverCropTool: lets the form's Save also save an open crop. */
  registerPendingSave?: (save: PendingCropSave | null) => void;
}) {
  const router = useRouter();
  const images = listCoverSources(recipe);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [cropping, setCropping] = useState(false);
  const [pending, start] = useTransition();

  // Default to the cover; fall back to it if the selected image went away.
  const selected = images.find((i) => i.path === selectedPath) ?? images[0] ?? null;
  const selectedIsCover = selected !== null && selected.path === images[0]?.path;
  // Name an imported image by what it shows, once scanned: older imports kept
  // the dish photo where the recipe page goes.
  const label = selected
    ? (recipe.image_labels as Record<string, { photo?: boolean; ingredients?: boolean; method?: boolean }> | undefined)?.[
        selected.path
      ]
    : undefined;
  const removeLabel = !label
    ? "Remove imported page"
    : label.ingredients || label.method
      ? "Remove recipe page"
      : label.photo
        ? "Remove photo"
        : "Remove image";

  function changed() {
    setSelectedPath(null);
    setCropping(false);
    router.refresh();
  }

  if (images.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 rounded-md border border-dashed bg-muted/40 px-4 py-6 text-center text-xs text-muted-foreground">
        <ImageIcon className="h-5 w-5" />
        This recipe has no images yet. Add a photo, then crop it into a cover here.
      </div>
    );
  }

  if (cropping && selected) {
    return (
      <CoverCropTool
        key={selected.path}
        recipeId={recipe.id}
        source={selected}
        onSaved={changed}
        onCancel={() => setCropping(false)}
        registerPendingSave={registerPendingSave}
      />
    );
  }

  function makeCover(source: CoverImageRef) {
    start(async () => {
      const result = await makeRecipeCoverAction({ recipeId: recipe.id, source });
      if (!result.ok) {
        toast.error(result.error ?? "Couldn't change the cover");
        return;
      }
      toast.success("Cover updated");
      changed();
    });
  }

  function removeImportPage(path: string) {
    start(async () => {
      const result = await removeImportPageAction({ recipeId: recipe.id, path });
      if (!result.ok) {
        toast.error(result.error ?? "Couldn't remove the page");
        return;
      }
      toast.success("Imported page removed");
      changed();
    });
  }

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
        {images.map((img, i) => (
          <Thumb
            key={img.path}
            image={img}
            isCover={i === 0}
            selected={img.path === selected?.path}
            onClick={() => setSelectedPath(img.path)}
          />
        ))}
      </div>

      {selected ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" onClick={() => setCropping(true)} disabled={pending}>
            <Crop className="mr-1.5 h-3.5 w-3.5" />
            Crop into cover
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => makeCover(selected)}
            disabled={pending || selectedIsCover}
          >
            <Star className="mr-1.5 h-3.5 w-3.5" />
            {selectedIsCover ? "This is the cover" : "Use as cover"}
          </Button>
          {selected.bucket === "recipe-uploads" ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => removeImportPage(selected.path)}
              disabled={pending}
              className="text-muted-foreground hover:text-destructive"
            >
              <X className="mr-1 h-3.5 w-3.5" />
              {removeLabel}
            </Button>
          ) : null}
        </div>
      ) : null}
      <p className="text-xs text-muted-foreground">
        Imported pages include the pages either side of the recipe — in a meal plan the photo of the
        dish is often on one of those. Cropping saves the cropped part as a new photo and makes it
        the cover. The image you cropped from stays on the recipe.
      </p>
    </div>
  );
}

function Thumb({
  image,
  isCover,
  selected,
  onClick,
}: {
  image: CoverImageRef;
  isCover: boolean;
  selected: boolean;
  onClick: () => void;
}) {
  const url = useSignedImage(image.path, image.bucket, { width: 240, height: 240, quality: 70 });
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      className={cn(
        "relative aspect-square overflow-hidden rounded-md border bg-muted transition",
        selected ? "ring-2 ring-primary ring-offset-2" : "hover:opacity-90",
      )}
    >
      {url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={url} alt="" className="h-full w-full object-cover" />
      ) : null}
      <span className="absolute bottom-1 left-1 rounded bg-background/90 px-1.5 py-0.5 text-[10px] font-medium">
        {isCover ? "Cover" : image.bucket === "recipe-uploads" ? "Imported page" : "Photo"}
      </span>
    </button>
  );
}
