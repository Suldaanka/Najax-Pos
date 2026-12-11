// Shared product image alias helper.
//
// Both productController (catalog) and dashboardController (top-selling
// products) need the same `image` and `imageUrl` fall-through behaviour:
// read `image` first, fall back to `imageUrl`, fall back to the first
// `images[].url`, fall back to null. Exporting from here means both
// controllers can keep the same contract.
//
// The same helper also carries the price a shopkeeper thinks in — per
// kilogram, per litre, per piece — next to the raw per-base-unit price the
// database keeps. A weight product priced at $0.0009 a gram is $0.90 a
// kilo; without this the client shows "$0.0009" while the till charges
// $0.90, and the server and the browser disagree about the price.

import { salePrice } from '@najax/shared/measurement';

export const withProductImageAlias = <T extends Record<string, any>>(product: T): T => {
    if (!product) return product;
    const imageFromImages = Array.isArray((product as any).images) && (product as any).images.length > 0
        ? (product as any).images[0]?.url ?? null
        : null;
    const image = (product as any).image ?? (product as any).imageUrl ?? imageFromImages ?? null;
    const price = salePrice(product as any);
    return {
        ...product,
        image,
        imageUrl: (product as any).imageUrl ?? image ?? null,
        sellingPricePerUnit: price.amount,
        sellingPriceUnit: price.unitCode,
        sellingPriceUnitLabel: price.unitLabel,
    } as T;
};