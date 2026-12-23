import { handleEntry } from "@/modules/access/access-service";

export const GET = (request: Request): Promise<Response> => handleEntry(request, "invite");
