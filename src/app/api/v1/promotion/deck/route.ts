import { handleDeckRequest } from "@/modules/promotion/deck-service";

// Authenticated per request, so never prerendered.
export const dynamic = "force-dynamic";

export const GET = (request: Request): Promise<Response> => handleDeckRequest(request);
