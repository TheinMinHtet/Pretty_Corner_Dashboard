import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluatePromotionStockout,
  executeStockAdjustment,
  getPromotionScopeStockSummary,
} from '../catalog-sync';
import { evaluateOrderPromotion } from '../../orders/order-lifecycle';
import {
  CreatePromotionSchema,
  UpdatePromotionSchema,
} from '../../../lib/dev-store/schemas';
import { Category, Product, Promotion } from '@/types/admin';

describe('evaluatePromotionStockout', () => {
  const mockProducts: Product[] = [
    {
      id: 'prod-in-stock',
      slug: 'rose-water',
      name: 'Rose Water Mist',
      sku: 'RW-001',
      description: '',
      brand: '',
      lowStockThreshold: 10,
      status: 'Active',
      regularPrice: 20000,
      stock: 5,
      categoryId: 'skincare',
      images: [],
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
      soldCount: 0,
    },
    {
      id: 'prod-out-stock',
      slug: 'serum-glow',
      name: 'Glow Serum',
      sku: 'SG-002',
      description: '',
      brand: '',
      lowStockThreshold: 10,
      status: 'Active',
      regularPrice: 35000,
      stock: 0,
      categoryId: 'skincare',
      images: [],
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
      soldCount: 0,
    },
  ];

  test('SINGLE_PRODUCT target tier: returns true when target product stock is 0', () => {
    const promo: Promotion = {
      id: 'p1',
      title: 'Serum Flash Sale',
      subtitle: '',
      code: 'SERUMFLASH',
      discountPercentage: 20,
      startDate: '2026-01-01',
      endDate: '2026-12-31',
      active: true,
      targetType: 'SINGLE_PRODUCT',
      targetSlug: 'serum-glow',
      redemptionMethod: 'CODE',
      usageCount: 0,
      bannerColor: '#FCEEF2',
      featuredProductIds: [],
      isOutOfStock: false,
    };

    assert.equal(evaluatePromotionStockout(promo, mockProducts), true);
  });

  test('SINGLE_PRODUCT target tier: returns false when target product has stock', () => {
    const promo: Promotion = {
      id: 'p2',
      title: 'Rose Mist Sale',
      subtitle: '',
      code: 'ROSEMIST',
      discountPercentage: 15,
      startDate: '2026-01-01',
      endDate: '2026-12-31',
      active: true,
      targetType: 'SINGLE_PRODUCT',
      targetSlug: 'rose-water',
      redemptionMethod: 'CODE',
      usageCount: 0,
      bannerColor: '#FCEEF2',
      featuredProductIds: [],
      isOutOfStock: false,
    };

    assert.equal(evaluatePromotionStockout(promo, mockProducts), false);
  });

  test('ENTIRE_STORE target tier: returns false (storewide campaigns remain active)', () => {
    const storewidePromo: Promotion = {
      id: 'p5',
      title: 'Storewide Holiday',
      subtitle: '',
      code: 'ALLSTORE',
      discountPercentage: 10,
      startDate: '2026-01-01',
      endDate: '2026-12-31',
      active: true,
      targetType: 'ENTIRE_STORE',
      redemptionMethod: 'CODE',
      usageCount: 0,
      bannerColor: '#FCEEF2',
      featuredProductIds: [],
      isOutOfStock: false,
    };

    assert.equal(evaluatePromotionStockout(storewidePromo, mockProducts), false);
  });

  test('executeStockAdjustment preserves manual isOutOfStock on ENTIRE_STORE and unrelated promotions', () => {
    const manualDepletedStorewide: Promotion = {
      id: 'p-store',
      title: 'Storewide Depleted',
      subtitle: '',
      code: 'MANUALSTOP',
      discountPercentage: 15,
      startDate: '2026-01-01',
      endDate: '2026-12-31',
      active: true,
      targetType: 'ENTIRE_STORE',
      redemptionMethod: 'CODE',
      usageCount: 0,
      bannerColor: '#FCEEF2',
      featuredProductIds: [],
      isOutOfStock: true,
    };

    const unrelatedSingleProductDepleted: Promotion = {
      id: 'p-other',
      title: 'Glow Serum Depleted',
      subtitle: '',
      code: 'SERUMSTOP',
      discountPercentage: 20,
      startDate: '2026-01-01',
      endDate: '2026-12-31',
      active: true,
      targetType: 'SINGLE_PRODUCT',
      targetSlug: 'serum-glow',
      redemptionMethod: 'CODE',
      usageCount: 0,
      bannerColor: '#FCEEF2',
      featuredProductIds: [],
      isOutOfStock: true,
    };

    const result = executeStockAdjustment(mockProducts[0], 'increase', 5, {
      actorName: 'Admin',
      promotions: [manualDepletedStorewide, unrelatedSingleProductDepleted],
      allProducts: mockProducts,
    });

    const storewideAfter = result.updatedPromotions?.find((p) => p.id === 'p-store');
    const unrelatedAfter = result.updatedPromotions?.find((p) => p.id === 'p-other');
    assert.equal(storewideAfter?.isOutOfStock, true);
    assert.equal(unrelatedAfter?.isOutOfStock, true);
  });

  test('executeStockAdjustment with allProducts keeps multi-product CATEGORY promo active if another item has stock', () => {
    const catPromo: Promotion = {
      id: 'p-cat',
      title: 'Skincare Edit',
      subtitle: '',
      code: 'SKIN15',
      discountPercentage: 15,
      startDate: '2026-01-01',
      endDate: '2026-12-31',
      active: true,
      targetType: 'CATEGORY',
      targetSlug: 'skincare',
      redemptionMethod: 'CODE',
      usageCount: 0,
      bannerColor: '#FCEEF2',
      featuredProductIds: [],
      isOutOfStock: false,
    };

    const productDroppingToZero: Product = {
      ...mockProducts[1],
      stock: 1,
    };
    const result = executeStockAdjustment(productDroppingToZero, 'decrease', 1, {
      actorName: 'Admin',
      promotions: [catPromo],
      allProducts: [mockProducts[0], productDroppingToZero],
    });

    const catAfter = result.updatedPromotions?.find((p) => p.id === 'p-cat');
    assert.equal(catAfter?.isOutOfStock, false);
  });
});

describe('CreatePromotionSchema & Depleted / Out-of-Stock State', () => {
  test('CreatePromotionSchema accepts null optional fields emitted by PromotionsPage', () => {
    const payloadFromUi = {
      title: 'Holiday Rose Glow Edit',
      subtitle: '',
      code: 'GLOW15',
      slug: 'holiday-rose-glow-edit',
      discountPercentage: 15,
      startDate: '2026-11-18',
      endDate: '2026-12-18',
      active: true,
      targetType: 'ENTIRE_STORE',
      targetSlug: null,
      redemptionMethod: 'CODE',
      usageLimit: null,
      minimumOrderAmount: 0,
      isOutOfStock: true,
      ctaText: null,
      ctaLink: null,
      bannerColor: '#FCEEF2',
      bannerImage: null,
      featuredProductIds: [],
    };

    const parsed = CreatePromotionSchema.safeParse(payloadFromUi);
    assert.equal(parsed.success, true, parsed.success ? undefined : parsed.error.message);
    if (parsed.success) {
      assert.equal(parsed.data.isOutOfStock, true);
      assert.equal(parsed.data.targetSlug, null);
      assert.equal(parsed.data.ctaText, null);
      assert.equal(parsed.data.ctaLink, null);
    }

    const patchParsed = UpdatePromotionSchema.safeParse({ isOutOfStock: false });
    assert.equal(patchParsed.success, true);
  });

  test('evaluateOrderPromotion blocks checkout when isOutOfStock is true and allows when toggled false', () => {
    const basePromo: Promotion = {
      id: 'p-toggle',
      title: 'Toggle Test Promo',
      subtitle: '',
      code: 'TOGGLE15',
      discountPercentage: 15,
      startDate: '2026-01-01',
      endDate: '2026-12-31',
      active: true,
      targetType: 'ENTIRE_STORE',
      redemptionMethod: 'CODE',
      usageCount: 0,
      bannerColor: '#FCEEF2',
      featuredProductIds: [],
      isOutOfStock: true,
    };

    const items = [{ productId: 'prod-in-stock', price: 20000, quantity: 1 }];
    const blocked = evaluateOrderPromotion('TOGGLE15', [basePromo], items, 20000, []);
    assert.equal(blocked.valid, false);
    assert.equal(blocked.discountAmount, 0);

    const restoredPromo: Promotion = { ...basePromo, isOutOfStock: false };
    const allowed = evaluateOrderPromotion('TOGGLE15', [restoredPromo], items, 20000, []);
    assert.equal(allowed.valid, true);
    assert.equal(allowed.discountAmount, 3000);
  });

  test('CATEGORY slug resolves against Supabase UUID categoryId via categories list', () => {
    const categories: Category[] = [
      {
        id: 'uuid-cat-skincare',
        name: 'Skincare',
        slug: 'skincare',
        description: '',
        active: true,
        createdAt: '2026-01-01',
      },
    ];
    const uuidProducts: Product[] = [
      {
        id: 'p-1',
        slug: 'rose-water',
        name: 'Rose Water Mist',
        sku: 'RW-001',
        description: '',
        brand: 'Pretty Corner',
        lowStockThreshold: 10,
        status: 'Active',
        regularPrice: 20000,
        stock: 3,
        categoryId: 'uuid-cat-skincare',
        images: [],
        createdAt: '2026-01-01',
        updatedAt: '2026-01-01',
        soldCount: 0,
      },
      {
        id: 'p-2',
        slug: 'serum-glow',
        name: 'Glow Serum',
        sku: 'SG-002',
        description: '',
        brand: 'Pretty Corner',
        lowStockThreshold: 10,
        status: 'Active',
        regularPrice: 35000,
        stock: 1,
        categoryId: 'uuid-cat-skincare',
        images: [],
        createdAt: '2026-01-01',
        updatedAt: '2026-01-01',
        soldCount: 0,
      },
    ];
    const catPromo: Promotion = {
      id: 'p-cat-uuid',
      title: 'Skincare Slug Promo',
      subtitle: '',
      code: 'SKINUUID',
      discountPercentage: 10,
      startDate: '2026-01-01',
      endDate: '2026-12-31',
      active: true,
      targetType: 'CATEGORY',
      targetSlug: 'skincare',
      redemptionMethod: 'CODE',
      usageCount: 0,
      bannerColor: '#FCEEF2',
      featuredProductIds: [],
      isOutOfStock: true,
    };

    // Restocking/adjusting p-2 to 0 while p-1 still has stock (3) must clear isOutOfStock to false
    const partialDeplete = executeStockAdjustment(uuidProducts[1], 'decrease', 1, {
      actorName: 'Admin',
      promotions: [catPromo],
      allProducts: uuidProducts,
      categories,
    });
    assert.equal(partialDeplete.updatedPromotions?.[0].isOutOfStock, false);

    // Summary reflects 1 of 2 products in stock
    const summary = getPromotionScopeStockSummary(
      'CATEGORY',
      'skincare',
      [uuidProducts[0], partialDeplete.updatedProduct],
      categories
    );
    assert.deepEqual(summary, { totalCount: 2, inStockCount: 1, outOfStockCount: 1 });

    // Checkout discount matches UUID product via category slug
    const evalResult = evaluateOrderPromotion(
      'SKINUUID',
      [{ ...catPromo, isOutOfStock: false }],
      [{ productId: 'p-1', price: 20000, quantity: 1 }],
      20000,
      uuidProducts,
      categories
    );
    assert.equal(evalResult.valid, true);
    assert.equal(evalResult.discountAmount, 2000);

    // Depleting the last in-stock product (p-1) flips isOutOfStock to true
    const fullDeplete = executeStockAdjustment(uuidProducts[0], 'decrease', 3, {
      actorName: 'Admin',
      promotions: [catPromo],
      allProducts: [uuidProducts[0], partialDeplete.updatedProduct],
      categories,
    });
    assert.equal(fullDeplete.updatedPromotions?.[0].isOutOfStock, true);
  });
});
