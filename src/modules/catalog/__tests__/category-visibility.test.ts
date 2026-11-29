import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  filterActiveCategories,
  filterStorefrontProducts,
  isProductVisibleToStorefront,
} from "../catalog-sync";
import { JsonFileStoreRepository } from "../../../lib/dev-store/repository";
import { Category, Product } from "../../../types/admin";

describe("Category deactivation storefront visibility", () => {
  const categories: Category[] = [
    {
      id: "cat-skincare",
      name: "Skincare",
      slug: "skincare",
      description: "",
      active: false,
      createdAt: "2026-11-01T00:00:00.000Z",
    },
    {
      id: "cat-makeup",
      name: "Makeup",
      slug: "makeup",
      description: "",
      active: true,
      createdAt: "2026-11-01T00:00:00.000Z",
    },
  ];

  const products: Product[] = [
    {
      id: "prod-1",
      slug: "barrier-serum",
      name: "Barrier Serum",
      sku: "SK-001",
      description: "",
      brand: "Pretty Corner",
      lowStockThreshold: 10,
      status: "Active",
      regularPrice: 25000,
      stock: 5,
      categoryId: "cat-skincare",
      images: [],
      soldCount: 0,
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
    },
    {
      id: "prod-2",
      slug: "lip-tint",
      name: "Lip Tint",
      sku: "MK-001",
      description: "",
      brand: "Pretty Corner",
      lowStockThreshold: 10,
      status: "Active",
      regularPrice: 18000,
      stock: 10,
      categoryId: "cat-makeup",
      images: [],
      soldCount: 0,
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
    },
  ];

  test("filterActiveCategories excludes deactivated categories", () => {
    const active = filterActiveCategories(categories);
    assert.deepEqual(
      active.map((c) => c.id),
      ["cat-makeup"]
    );
  });

  test("filterStorefrontProducts and isProductVisibleToStorefront hide products in deactivated categories", () => {
    const visible = filterStorefrontProducts(products, categories);
    assert.deepEqual(
      visible.map((p) => p.id),
      ["prod-2"]
    );
    assert.equal(isProductVisibleToStorefront(products[0], categories), false);
    assert.equal(isProductVisibleToStorefront(products[1], categories), true);
  });

  test("JsonFileStoreRepository.listCategoriesPaginated filters active vs inactive categories", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pc-cat-test-"));
    const origCwd = process.cwd();
    process.chdir(tmpDir);
    try {
      const repo = new JsonFileStoreRepository();
      const all = await repo.listCategories();
      const target = all.find((c) => c.slug === "skincare");
      assert.ok(target);

      await repo.updateCategory(target.id, { active: false });

      const activePage = await repo.listCategoriesPaginated({
        page: 1,
        limit: 10,
        status: "active",
      });
      assert.equal(
        activePage.items.some((c) => c.id === target.id),
        false
      );

      const inactivePage = await repo.listCategoriesPaginated({
        page: 1,
        limit: 10,
        status: "inactive",
      });
      assert.deepEqual(
        inactivePage.items.map((c) => c.id),
        [target.id]
      );
    } finally {
      process.chdir(origCwd);
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
