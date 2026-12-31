// Type-only re-exports, so client components never pull the read service into the bundle.
export type { CatalogDiscovery, CatalogFacets, CocktailCard, CocktailDetail, CocktailSort, GateTeaser, GateTeaserCard, GateTeaserHeroPhoto } from "@/modules/catalog/read-service";
export type { MissingRequiredItem } from "@/modules/catalog/makeable";
