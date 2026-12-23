import { handleAvatarMediaRequest } from "@/modules/media/media-streaming";

export const GET = async (
  request: Request,
  context: { params: Promise<{ userId: string; avatarHash16: string }> },
): Promise<Response> => handleAvatarMediaRequest(request, await context.params);
