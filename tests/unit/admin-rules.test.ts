import { describe, expect, it } from "vitest";
import {
  duplicateKey,
  fillEmptyOnly,
  findDuplicateGroups,
  jobFolder,
  pickPagesToDelete,
  recipeIssues,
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
        ingredientCount: 0,
        instructionCount: 0,
        tags: [],
        mealTypes: [],
        cuisines: [],
        prepTimeMin: null,
      }),
    ).toEqual(["dish_photo", "recipe_page", "ingredients", "instructions", "tags", "meal_type", "cuisine", "times"]);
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
