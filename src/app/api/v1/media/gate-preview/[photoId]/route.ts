import { handleGatePreviewMediaRequest } from "@/modules/media/media-streaming";

export const GET = async (request: Request, context: { params: Promise<{ photoId: string }> }): Promise<Response> =>
  handleGatePreviewMediaRequest(request, await context.params);
