// Shared product image alias helper.
//
// Both productController (catalog) and dashboardController (top-selling
// products) need the same `image` and `imageUrl` fall-through behaviour:
// read `image` first, fall back to `imageUrl`, fall back to the first
// `images[].url`, fall back to null. Exporting from here means both
// controllers can keep the same contract.

export const withProductImageAlias = <T extends Record<string, any>>(product: T): T => {
    if (!product) return product;
    const imageFromImages = Array.isArray((product as any).images) && (product as any).images.length > 0
        ? (product as any).images[0]?.url ?? null
        : null;
    const image = (product as any).image ?? (product as any).imageUrl ?? imageFromImages ?? null;
    return {
        ...product,
        image,
        imageUrl: (product as any).imageUrl ?? image ?? null,
    } as T;
};