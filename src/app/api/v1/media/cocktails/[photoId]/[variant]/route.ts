import { handleCocktailPhotoMediaRequest } from "@/modules/media/media-streaming";

export const GET = async (
  request: Request,
  context: { params: Promise<{ photoId: string; variant: string }> },
): Promise<Response> => handleCocktailPhotoMediaRequest(request, await context.params);
