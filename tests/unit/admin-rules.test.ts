import { describe, expect, it } from "vitest";
import {
  coverCandidatePages,
  duplicateKey,
  fillEmptyOnly,
  imageStatus,
  findDuplicateGroups,
  jobFolder,
  needsScan,
  normalizeCoverBox,
  pickPagesToDelete,
  recipeIssues,
  tightenToPhoto,
  type AiTags,
  type DetailFields,
  type HealthRow,
} from "@/lib/admin/rules";

describe("tidy images", () => {
  it("finds the import folder of a rendered page only", () => {
    expect(jobFolder("h1/job1/page-012.jpg")).toBe("h1/job1");
    expect(jobFolder("h1/job1/original.pdf")).toBeNull();
    expect(jobFolder("h1/cover-abc.jpg")).toBeNull();
    expect(jobFolder(null)).toBeNull();
  });

  it("deletes unreferenced pages and never other files", () => {
    const files = [
      { name: "h1/j1/page-001.jpg", size: 10 },
      { name: "h1/j1/page-002.jpg", size: 20 },
      { name: "h1/j1/page-003.jpg", size: 30 },
      { name: "h1/j1/source.pdf", size: 99 },
    ];
    const keep = new Set(["h1/j1/page-002.jpg"]);
    expect(pickPagesToDelete(files, keep).map((f) => f.name)).toEqual([
      "h1/j1/page-001.jpg",
      "h1/j1/page-003.jpg",
    ]);
  });
});

describe("health check", () => {
  const healthy: HealthRow = {
    imagePaths: ["cover.jpg"],
    coverImagePath: "h/j/page-001.jpg",
    imageLabels: {
      "cover.jpg": { photo: true, ingredients: false, method: false, matches: "yes" },
      "h/j/page-001.jpg": { photo: false, ingredients: true, method: true, matches: null, textMatches: "yes" },
    },
    sourceKind: "pdf",
    ingredientCount: 5,
    instructionCount: 3,
    tags: ["quick"],
    mealTypes: ["dinner"],
    cuisines: ["thai"],
    prepTimeMin: 10,
    cookTimeMin: null,
  };

  it("passes a complete recipe", () => {
    expect(recipeIssues(healthy)).toEqual([]);
  });

  it("lists everything that is missing", () => {
    expect(
      recipeIssues({
        ...healthy,
        imagePaths: [],
        coverImagePath: null,
        imageLabels: {},
        ingredientCount: 0,
        instructionCount: 0,
        tags: [],
        mealTypes: [],
        cuisines: [],
        prepTimeMin: null,
      }),
    ).toEqual(["dish_photo", "recipe_page", "ingredients", "instructions", "tags", "meal_type", "cuisine", "times"]);
  });

  it("judges images by what they show once scanned", () => {
    // An older import: the dish photo sits where the recipe page goes.
    const may = {
      ...healthy,
      imagePaths: [],
      coverImagePath: "h/j/photo.jpg",
      imageLabels: { "h/j/photo.jpg": { photo: true, ingredients: false, method: false, matches: "yes" as const } },
    };
    expect(recipeIssues(may)).toEqual(["recipe_page"]);
    expect(imageStatus(may).group).toBe("photo_only");
  });

  it("guesses from storage until scanned, and says so", () => {
    const issues = recipeIssues({ ...healthy, imageLabels: {} });
    expect(issues).toEqual(["not_scanned"]);
  });

  it("needs no recipe page for a recipe typed in", () => {
    const manual = { ...healthy, sourceKind: "manual", coverImagePath: null, imageLabels: { "cover.jpg": healthy.imageLabels["cover.jpg"]! } };
    expect(recipeIssues(manual)).toEqual([]);
  });

  it("counts a photo of a different dish as no photo", () => {
    const wrong = { ...healthy, imageLabels: { ...healthy.imageLabels, "cover.jpg": { photo: true, ingredients: false, method: false, matches: "no" as const } } };
    expect(recipeIssues(wrong)).toEqual(["dish_photo", "photo_mismatch"]);
  });

  it("counts another recipe's page as no recipe page", () => {
    // An import that saved the wrong page: its photo and text are another recipe's.
    const wrongPage = {
      ...healthy,
      imagePaths: [],
      imageLabels: {
        "h/j/page-001.jpg": { photo: true, ingredients: true, method: true, matches: "no" as const, textMatches: "no" as const },
      },
    };
    expect(recipeIssues(wrongPage)).toEqual(["dish_photo", "recipe_page", "photo_mismatch", "page_mismatch"]);
    expect(imageStatus(wrongPage).group).toBe("neither");
  });

  it("rescans pages scanned before text matching, but not photos", () => {
    expect(needsScan(undefined)).toBe(true);
    expect(needsScan({ photo: false, ingredients: true, method: true, matches: null })).toBe(true);
    expect(needsScan({ photo: true, ingredients: false, method: false, matches: "yes" })).toBe(false);
    expect(needsScan({ photo: false, ingredients: true, method: false, matches: null, textMatches: "unsure" })).toBe(false);
  });
});

describe("fill missing details", () => {
  const empty: DetailFields = {
    tags: [],
    mealTypes: [],
    cuisines: [],
    dietTypes: [],
    cookingMethods: [],
    occasions: [],
    difficulty: null,
  };
  const ai: AiTags = {
    tags: ["Quick Meals", "high protein"],
    meal_types: ["dinner"],
    cuisines: ["Thai"],
    diet_types: ["gluten free"],
    cooking_methods: [],
    occasions: [],
    difficulty: "easy",
  };

  it("fills empty fields", () => {
    expect(fillEmptyOnly(empty, ai)).toEqual({
      tags: ["quick meals", "high protein"],
      mealTypes: ["dinner"],
      cuisines: ["thai"],
      dietTypes: ["gluten free"],
      difficulty: "easy",
    });
  });

  it("never replaces what is already there", () => {
    const current = { ...empty, tags: ["mine"], cuisines: ["italian"], mealTypes: ["lunch"], difficulty: "hard" };
    expect(fillEmptyOnly(current, ai)).toEqual({ dietTypes: ["gluten free"] });
  });

  it("falls back to the other lists when the AI gives no tags", () => {
    expect(fillEmptyOnly(empty, { ...ai, tags: [] }).tags).toEqual(["thai", "gluten free"]);
  });
});

describe("find duplicates", () => {
  it("matches titles that differ only in case, spacing or punctuation", () => {
    expect(duplicateKey("Mango & Lime  Slice!")).toBe(duplicateKey("mango and lime slice"));
  });

  it("groups duplicates oldest first and ignores singles", () => {
    const rows = [
      { id: "b", title: "Pumpkin Ravioli", createdAt: "2026-08-20T13:02:00Z" },
      { id: "a", title: "pumpkin ravioli", createdAt: "2026-08-20T12:40:00Z" },
      { id: "c", title: "Banana Bread", createdAt: "2026-08-01T00:00:00Z" },
    ];
    expect(findDuplicateGroups(rows).map((g) => g.map((r) => r.id))).toEqual([["a", "b"]]);
  });
});

describe("suggest covers", () => {
  it("keeps a sensible box inside the page", () => {
    expect(normalizeCoverBox({ x: 60, y: 10, width: 50, height: 40 })).toEqual({ x: 60, y: 10, width: 40, height: 40 });
  });

  it("rejects boxes too small to be a photo", () => {
    expect(normalizeCoverBox({ x: 10, y: 10, width: 5, height: 50 })).toBeNull();
    expect(normalizeCoverBox(null)).toBeNull();
  });

  it("lists the pages in page order, once each", () => {
    expect(coverCandidatePages("h/j/page-013.jpg", ["h/j/page-014.jpg", "h/j/page-011.jpg", "h/j/page-013.jpg"])).toEqual([
      "h/j/page-011.jpg",
      "h/j/page-013.jpg",
      "h/j/page-014.jpg",
    ]);
  });
});

describe("tighten to photo", () => {
  // 100×100 page: white, a grey "photo" at x 10–89, y 10–59, and a line of
  // "text" (sparse dark pixels) at y 70–72.
  function page() {
    const g = new Uint8Array(100 * 100).fill(255);
    for (let y = 10; y < 60; y++) for (let x = 10; x < 90; x++) g[y * 100 + x] = 120;
    for (let y = 70; y < 73; y++) for (let x = 10; x < 90; x += 8) g[y * 100 + x] = 0;
    return g;
  }

  it("trims white page and text from a loose box", () => {
    const t = tightenToPhoto(page(), 100, 100, { x: 2, y: 2, width: 96, height: 80 });
    expect(t).toEqual({ x: 10, y: 10, width: 80, height: 50 });
  });

  it("leaves a box alone when it is already the photo", () => {
    expect(tightenToPhoto(page(), 100, 100, { x: 10, y: 10, width: 80, height: 50 })).toEqual({
      x: 10,
      y: 10,
      width: 80,
      height: 50,
    });
  });

  it("falls back to the box when the page is blank", () => {
    const blank = new Uint8Array(100 * 100).fill(255);
    const box = { x: 5, y: 5, width: 50, height: 50 };
    expect(tightenToPhoto(blank, 100, 100, box)).toEqual(box);
  });
});
