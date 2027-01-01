import { validationError } from "@/lib/http/errors";
import { parsePaginationParams } from "@/lib/http/pagination";
import {
  accessRoute,
  createPrintedCode,
  listPrintedCodes,
  parseBody,
  readBodyText,
} from "@/modules/access/access-service";
import { PRINTED_CODE_POLICY, printedCodeBody, printedCodeStatusFilter } from "@/modules/access/openapi-access";

export const POST = (request: Request): Promise<Response> =>
  accessRoute(request, PRINTED_CODE_POLICY, async (auth) => {
    const rawBody = await readBodyText(request);
    const { label } = parseBody(rawBody, printedCodeBody);
    return createPrintedCode({
      auth,
      idempotencyKey: request.headers.get("idempotency-key"),
      path: new URL(request.url).pathname,
      rawBody,
      label,
    });
  });

export const GET = (request: Request): Promise<Response> =>
  accessRoute(request, PRINTED_CODE_POLICY, async (auth) => {
    const { searchParams } = new URL(request.url);
    const page = parsePaginationParams(searchParams);
    const status = printedCodeStatusFilter.safeParse(searchParams.get("status") ?? "active");
    if (!status.success) {
      throw validationError([
        { field: "status", code: "invalid_value", message: "status must be active, revoked, ended or all" },
      ]);
    }
    return { body: await listPrintedCodes({ ...page, status: status.data }, auth.requestId) };
  });
