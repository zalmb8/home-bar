// ADR-0004: JSON request bodies reject unknown keys. A documented body schema that admits them fails here; runtime parsers are covered by the route tests.
import { describe, expect, it } from "vitest";

import { buildOpenApiDocument } from "@/lib/openapi/manifest";

/** Paths of the object schemas, nested ones included, that admit unlisted keys. */
function open(schema: unknown, at: string): string[] {
  if (!schema || typeof schema !== "object") return [];
  const node = schema as Record<string, unknown>;
  const own = node.properties !== undefined || node.type === "object";
  return [
    ...(own && node.additionalProperties !== false ? [at] : []),
    ...Object.entries(node).flatMap(([key, value]) => open(value, `${at}.${key}`)),
  ];
}

describe("OpenAPI request bodies", () => {
  it("closes every JSON request body to unknown keys", () => {
    const bodies = Object.entries(buildOpenApiDocument().paths ?? {}).flatMap(([path, operations]) =>
      Object.entries(operations as Record<string, { requestBody?: { content?: Record<string, { schema: unknown }> } }>)
        .map(([method, operation]) => ({
          name: `${method} ${path}`,
          schema: operation.requestBody?.content?.["application/json"]?.schema,
        }))
        .filter((body) => body.schema),
    );
    expect(bodies.length).toBeGreaterThan(15);
    // A `$ref` body would pass unchecked, so none is expected.
    expect(bodies.filter((body) => JSON.stringify(body.schema).includes('"$ref"'))).toEqual([]);
    expect(bodies.flatMap((body) => open(body.schema, body.name))).toEqual([]);
  });
});
