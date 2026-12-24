import { handleUploadPhoto } from "@/modules/catalog/photo-service";

export const POST = async (request: Request, context: { params: Promise<{ cocktailId: string }> }): Promise<Response> =>
  handleUploadPhoto(request, await context.params);
