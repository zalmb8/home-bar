import { buildOpenApiDocumentFrom, openApiRegistry } from "./registry";

let registered = false;

/**
 * The explicit list of `/api/v1/*` path registrations. Every story that adds a route appends it
 * here, directly or through a handler-free schema module, so the document never depends on which
 * route handlers have been loaded.
 */
export function registerApiRoutes(): void {
  if (registered) return;
  registered = true;
  // Append openApiRegistry.registerPath(...) calls below.
}

export function buildOpenApiDocument() {
  registerApiRoutes();
  return buildOpenApiDocumentFrom(openApiRegistry);
}
