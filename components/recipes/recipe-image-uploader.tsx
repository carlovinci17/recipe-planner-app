"use client";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import { useDropzone } from "react-dropzone";
import { Loader2, Star, Trash2, Upload } from "lucide-react";
import { toast } from "sonner";
import { useSignedImage } from "@/components/recipes/use-signed-image";
import { uploadViaServer } from "@/components/recipes/upload-via-server";
import {
  attachRecipeImageAction,
  removeRecipeImageAction,
  setRecipeCoverAction,
  signRecipeImageUploadAction,
} from "@/app/(app)/recipes/[id]/actions";

type Props = {
  recipeId: string;
  householdId: string;
  /** Existing image_paths (in recipe-images bucket). image_paths[0] is the cover. */
  initialPaths: string[];
};

/**
 * Drop-or-click image uploader for a recipe. Files go to Azure Blob through
 * /api/storage/upload (see uploadViaServer). image_paths[0] is the displayed
 * cover; users can promote any other image to cover.
 */
export function RecipeImageUploader({ recipeId, householdId, initialPaths }: Props) {
  const router = useRouter();
  const [paths, setPaths] = useState<string[]>(initialPaths);
  const [busy, setBusy] = useState(false);

  const onDrop = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      setBusy(true);
      try {
        for (const file of files) {
          const sign = await signRecipeImageUploadAction({
            recipeId,
            householdId,
            fileName: file.name,
            contentType: file.type || "image/png",
          });
          if (!sign.ok) throw new Error(sign.error);

          // Upload through the server: Blob access is keyless, so there is no
          // signed URL to PUT to. The route sharp-caps a cover to WebP, which
          // CHANGES the extension — always use the path it returns, not the one
          // we sent.
          const storedPath = await uploadViaServer({
            container: "recipe-images",
            path: sign.path,
            file,
            cap: "cover",
          });

          const attach = await attachRecipeImageAction({
            recipeId,
            path: storedPath,
          });
          if (!attach.ok) throw new Error(attach.error);

          setPaths((prev) => [...prev, storedPath]);
        }
        toast.success("Image added");
        router.refresh();
      } catch (err) {
        toast.error(`Upload failed: ${(err as Error).message}`);
      } finally {
        setBusy(false);
      }
    },
    [recipeId, householdId, router],
  );

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    accept: { "image/*": [".png", ".jpg", ".jpeg", ".webp", ".heic"] },
    maxSize: 10 * 1024 * 1024, // 10MB
    multiple: true,
    disabled: busy,
  });

  async function promoteToCover(path: string) {
    setPaths((prev) => [path, ...prev.filter((p) => p !== path)]);
    const r = await setRecipeCoverAction({ recipeId, path });
    if (!r.ok) toast.error(r.error ?? "Failed to set cover");
    router.refresh();
  }

  async function remove(path: string) {
    setPaths((prev) => prev.filter((p) => p !== path));
    const r = await removeRecipeImageAction({ recipeId, path });
    if (!r.ok) toast.error(r.error ?? "Failed to delete image");
    router.refresh();
  }

  const cover = paths[0] ?? null;

  return (
    <div className="space-y-3">
      <div
        {...getRootProps()}
        className={`flex cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed p-6 text-center transition-colors ${
          isDragActive ? "border-primary bg-accent" : "border-muted hover:bg-accent/40"
        }`}
      >
        <input {...getInputProps()} />
        {busy ? (
          <Loader2 className="mb-2 h-6 w-6 animate-spin text-muted-foreground" />
        ) : (
          <Upload className="mb-2 h-6 w-6 text-muted-foreground" />
        )}
        <p className="text-sm font-medium">
          {isDragActive ? "Drop here" : "Drop images or click to upload"}
        </p>
        <p className="mt-0.5 text-xs text-muted-foreground">PNG, JPG, WebP, HEIC up to 10MB</p>
      </div>

      {paths.length > 0 ? (
        <div className="grid grid-cols-3 gap-2">
          {paths.map((p) => (
            <RecipeImageThumb
              key={p}
              path={p}
              isCover={cover === p}
              onSetCover={() => promoteToCover(p)}
              onRemove={() => remove(p)}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function RecipeImageThumb({
  path,
  isCover,
  onSetCover,
  onRemove,
}: {
  path: string;
  isCover: boolean;
  onSetCover: () => void;
  onRemove: () => void;
}) {
  // Uploader thumbnail grid renders aspect-square ~150px tiles; 320 keeps
  // them crisp at 2× without shipping the full uploaded asset.
  const url = useSignedImage(path, "recipe-images", {
    width: 320,
    height: 320,
    resize: "cover",
    quality: 75,
  });
  // Delete is permanent (the blob goes too), so the first tap arms it and the
  // second confirms. Leaving the button disarms it.
  const [confirming, setConfirming] = useState(false);

  // Controls sit in the corners and are always visible: a hover-only overlay
  // can't be reached on a touch screen, and a centred button row overflowed
  // the ~90px tiles on narrow layouts.
  const chip =
    "absolute flex h-8 items-center justify-center gap-1 rounded-full shadow-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

  return (
    <div className="relative aspect-square overflow-hidden rounded-md border bg-muted">
      {url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={url} alt="Recipe" className="h-full w-full object-cover" />
      ) : null}
      {isCover ? (
        <div className="absolute left-1 top-1 rounded bg-primary px-1.5 py-0.5 text-[10px] font-medium uppercase text-primary-foreground">
          Cover
        </div>
      ) : (
        <button
          type="button"
          onClick={onSetCover}
          aria-label="Make this the cover"
          title="Make this the cover"
          className={`${chip} left-1 top-1 w-8 bg-background/90 text-foreground hover:bg-background`}
        >
          <Star className="h-4 w-4" />
        </button>
      )}
      <button
        type="button"
        onClick={() => (confirming ? onRemove() : setConfirming(true))}
        onBlur={() => setConfirming(false)}
        aria-label={confirming ? "Tap again to delete this image" : "Delete image"}
        title={confirming ? "Tap again to delete" : "Delete image"}
        className={`${chip} right-1 top-1 ${
          confirming
            ? "bg-destructive px-2.5 text-xs font-medium text-destructive-foreground"
            : "w-8 bg-background/90 text-destructive hover:bg-background"
        }`}
      >
        <Trash2 className="h-4 w-4" />
        {confirming ? "Delete" : null}
      </button>
    </div>
  );
}
