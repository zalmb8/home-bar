import { handleDeletePhoto, handleUpdatePhoto } from "@/modules/catalog/photo-service";

type Context = { params: Promise<{ cocktailId: string; photoId: string }> };

export const PATCH = async (request: Request, context: Context): Promise<Response> =>
  handleUpdatePhoto(request, await context.params);

export const DELETE = async (request: Request, context: Context): Promise<Response> =>
  handleDeletePhoto(request, await context.params);
