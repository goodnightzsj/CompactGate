import { expect, it } from "vitest";
import { upstreamResourceHeaderIdentity } from "../src/server/credentials.js";

it("uses the effective resource headers independent of casing, order and transport metadata", () => {
  const identity = upstreamResourceHeaderIdentity({ "X-Tenant": "synthetic-tenant", Authorization: "Bearer synthetic",
    "OpenAI-Project": "synthetic-project", "content-length": "10", "user-agent": "synthetic-client" }, ["X-TENANT"]);
  expect(identity).toEqual(upstreamResourceHeaderIdentity({ "openai-project": "synthetic-project", authorization: "Bearer synthetic",
    "x-tenant": "synthetic-tenant", "content-length": "20", "user-agent": "other-client" }, ["x-tenant"]));
  expect(identity).toEqual([["authorization", "Bearer synthetic"], ["openai-project", "synthetic-project"], ["x-tenant", "synthetic-tenant"]]);
});

it("retains the OAuth account identity across token refresh but distinguishes accounts", () => {
  const identity = upstreamResourceHeaderIdentity({ authorization: "Bearer before", "chatgpt-account-id": "synthetic-a" }, [], true);
  expect(identity).toEqual(upstreamResourceHeaderIdentity({ authorization: "Bearer after", "chatgpt-account-id": "synthetic-a" }, [], true));
  expect(identity).not.toEqual(upstreamResourceHeaderIdentity({ authorization: "Bearer after", "chatgpt-account-id": "synthetic-b" }, [], true));
});
