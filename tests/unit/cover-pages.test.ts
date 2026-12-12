import { describe, it, expect } from "vitest";
import { recipePageIndex, recipePagePaths } from "@/lib/ingestion/cover-pages";
import { listCoverSources, listRecipeImages } from "@/lib/recipes/cover-image";

const pages = Array.from({ length: 10 }, (_, i) => `h/j/page-${i}.jpg`);

describe("recipePagePaths", () => {
  it("keeps the recipe's page as the cover and two pages either side", () => {
    expect(recipePagePaths(pages, 5)).toEqual({
      cover: "h/j/page-4.jpg",
      nearby: ["h/j/page-2.jpg", "h/j/page-3.jpg", "h/j/page-5.jpg", "h/j/page-6.jpg"],
    });
  });

  it("stops at the start and end of the document", () => {
    expect(recipePagePaths(pages, 1).nearby).toEqual(["h/j/page-1.jpg", "h/j/page-2.jpg"]);
    expect(recipePagePaths(pages, 10).nearby).toEqual(["h/j/page-7.jpg", "h/j/page-8.jpg"]);
  });

  it("falls back to the first page when the page is unknown or out of range", () => {
    expect(recipePagePaths(pages, null).cover).toBe("h/j/page-0.jpg");
    expect(recipePagePaths(pages, 99).cover).toBe("h/j/page-0.jpg");
  });

  it("handles a job with no pages", () => {
    expect(recipePagePaths([], 3)).toEqual({ cover: null, nearby: [] });
  });
});

describe("recipePageIndex", () => {
  const skim = [
    { title: "Salad", source_page_index: 3 },
    { title: "Salad Nicoise", source_page_index: 7 },
    { title: "Crustless Smoked Salmon & Herb Quiche", source_page_index: 14 },
  ];

  it("takes the skim's whole-document page over the extraction's chunk page", () => {
    expect(recipePageIndex({ title: "Salad Nicoise", source_page_index: 2 }, skim)).toBe(7);
  });

  it("prefers an exact title over a prefix", () => {
    expect(recipePageIndex({ title: "Salad", source_page_index: 1 }, skim)).toBe(3);
  });

  it("matches when one pass words the title longer", () => {
    expect(
      recipePageIndex(
        { title: "Crustless Smoked Salmon & Herb Quiche with Garden Salad", source_page_index: 2 },
        skim,
      ),
    ).toBe(14);
  });

  it("falls back to the extraction's page without a skim match", () => {
    expect(recipePageIndex({ title: "Muffins", source_page_index: 4 }, skim)).toBe(4);
    expect(recipePageIndex({ title: "Muffins", source_page_index: 4 }, null)).toBe(4);
  });
});

describe("listCoverSources", () => {
  const recipe = {
    image_paths: ["h/photo.webp"],
    cover_image_path: "h/j/page-4.jpg",
    import_page_paths: ["h/j/page-3.jpg", "h/j/page-4.jpg", "h/j/page-5.jpg"],
  };

  it("lists the recipe's images first, then the nearby pages, once each", () => {
    expect(listCoverSources(recipe)).toEqual([
      { path: "h/photo.webp", bucket: "recipe-images" },
      { path: "h/j/page-4.jpg", bucket: "recipe-uploads" },
      { path: "h/j/page-3.jpg", bucket: "recipe-uploads" },
      { path: "h/j/page-5.jpg", bucket: "recipe-uploads" },
    ]);
  });

  it("leaves the gallery's list unchanged", () => {
    expect(listRecipeImages(recipe)).toHaveLength(2);
  });
});
