import { handleUploadPhoto, withMiddlewareDefaults } from "@/modules/catalog/photo-service";

export const POST = async (request: Request, context: { params: Promise<{ cocktailId: string }> }): Promise<Response> =>
  handleUploadPhoto(request, await context.params);

// Next would answer these itself, without an X-Request-Id or run-time HSTS. The statuses and the
// OPTIONS `Allow` value are the ones it uses; HEAD follows GET.
const fixed = (status: number) => (request: Request) =>
  withMiddlewareDefaults(request, async () => new Response(null, { status, headers: { Allow: "OPTIONS, POST" } }));

export const GET = fixed(405);
export const PUT = fixed(405);
export const PATCH = fixed(405);
export const DELETE = fixed(405);
export const OPTIONS = fixed(204);
