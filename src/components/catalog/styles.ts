// Class strings shared by the catalog views; the palette matches the access screens.
const control =
  "inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-center text-sm font-medium";
export const primaryLink = `${control} bg-amber-400 px-4 py-2 text-neutral-950`;
export const secondaryLink = `${control} border border-neutral-600 px-4 py-2 text-neutral-100`;
export const textLink = `${control} px-2 underline underline-offset-4`;
export const noticeClass = "rounded-lg border border-amber-500 bg-amber-950/40 p-3 text-sm";

const pill = "inline-flex max-w-full items-center rounded-full border px-2 py-0.5 text-xs wrap-anywhere";
export const tagPill = `${pill} border-neutral-700 text-neutral-300`;
export const stockPill = (inStock: boolean) =>
  `${pill} ${inStock ? "border-emerald-600 text-emerald-300" : "border-amber-700 text-amber-300"}`;
export const stockLabel = (inStock: boolean) => (inStock ? "In Stock" : "Out of Stock");
