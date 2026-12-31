import { registerAccessRoutes } from "../../modules/access/openapi-access";
import { registerTokenRoutes } from "../../modules/access/openapi-tokens";
import { registerCatalogFeatureRoutes } from "../../modules/catalog/openapi-catalog-feature";
import { registerCatalogPhotoRoutes } from "../../modules/catalog/openapi-catalog-photos";
import { registerCatalogReadRoutes } from "../../modules/catalog/openapi-catalog-read";
import { registerCatalogWriteRoutes } from "../../modules/catalog/openapi-catalog-write";
import { registerExportRoutes } from "../../modules/media/openapi-export";
import { registerMediaRoutes } from "../../modules/media/openapi-media";
import { registerPromotionRoutes } from "../../modules/promotion/openapi-promotion";
import { registerModerationRoutes } from "../../modules/reviews/openapi-moderation";
import { registerReviewRoutes } from "../../modules/reviews/openapi-reviews";
import { buildOpenApiDocumentFrom, openApiRegistry } from "./registry";

let registered = false;

/**
 * The explicit list of `/api/v1/*` path registrations. Every story that adds a route appends it
 * here, directly or through a handler-free schema module, so the document never depends on which
 * route handlers have been loaded.
 */
export function registerApiRoutes(): void {
  if (registered) return;
  // Append openApiRegistry.registerPath(...) calls here.
  registerAccessRoutes();
  registerTokenRoutes();
  registerMediaRoutes();
  registerExportRoutes();
  registerCatalogReadRoutes();
  registerCatalogFeatureRoutes();
  registerCatalogPhotoRoutes();
  registerCatalogWriteRoutes();
  registerReviewRoutes();
  registerModerationRoutes();
  registerPromotionRoutes();

  // Set last, so a registration that throws is retried instead of being latched as done.
  registered = true;
}

export function buildOpenApiDocument() {
  registerApiRoutes();
  return buildOpenApiDocumentFrom(openApiRegistry);
}
