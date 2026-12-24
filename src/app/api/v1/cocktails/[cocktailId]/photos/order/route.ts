import { handleReorderPhotos } from "@/modules/catalog/photo-service";

export const PUT = async (request: Request, context: { params: Promise<{ cocktailId: string }> }): Promise<Response> =>
  handleReorderPhotos(request, await context.params);
