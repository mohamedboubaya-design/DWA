/**
 * Unit tests for licence documents: reading the uploaded file, and the
 * Supabase Storage client against a fake Supabase. No database or keys needed:
 *   npx tsx --test test/licence.test.ts
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MAX_LICENCE_BYTES, parseLicenceFile } from "../src/auth/licence-file";
import { licenceStorageFromEnv, supabaseLicenceStorage } from "../src/auth/licence-storage";
import { ApiError } from "../src/errors";

const dataUrl = (type: string, content: string | Buffer) => `data:${type};base64,${Buffer.from(content).toString("base64")}`;

const PDF = "%PDF-1.4\n%%EOF\n";
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]);

describe("parseLicenceFile", () => {
  test("accepts PDFs and photos, and reads the type from the bytes", () => {
    const cases: [string, string | Buffer, string, string][] = [
      ["application/pdf", PDF, "application/pdf", "pdf"],
      ["image/jpeg", JPEG, "image/jpeg", "jpg"],
      ["image/png", PNG, "image/png", "png"],
      ["image/webp", WEBP, "image/webp", "webp"],
      ["application/octet-stream", PDF, "application/pdf", "pdf"], // what the browser claims doesn't matter
    ];
    for (const [claimed, content, contentType, extension] of cases) {
      const result = parseLicenceFile(dataUrl(claimed, content));
      assert.ok("file" in result, claimed);
      assert.equal(result.file.contentType, contentType);
      assert.equal(result.file.extension, extension);
      assert.deepEqual(result.file.data, Buffer.from(content));
    }
  });

  test("refuses anything else", () => {
    const cases = {
      "plain text": dataUrl("application/pdf", "hello"),
      "an HTML page": dataUrl("image/png", "<html><script>alert(1)</script>"),
      "not a data URL": "licence.pdf",
      "not base64": "data:application/pdf;base64,@@@@",
      "no base64 marker": `data:application/pdf,${PDF}`,
      empty: "data:application/pdf;base64,",
      "over 5 MB": dataUrl("application/pdf", Buffer.concat([Buffer.from(PDF), Buffer.alloc(MAX_LICENCE_BYTES)])),
    };
    for (const [name, value] of Object.entries(cases)) {
      assert.ok("error" in parseLicenceFile(value), name);
    }
  });
});

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A fetch that records each request and answers with the next canned response. */
function fakeSupabase(responses: { status: number; body: unknown }[]) {
  const calls: Call[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      method: init?.method ?? "GET",
      url: String(input),
      headers: init?.headers as Record<string, string>,
      body: init?.body,
    });
    const next = responses.shift() ?? { status: 500, body: { message: "unexpected request" } };
    return new Response(JSON.stringify(next.body), { status: next.status });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const URL_ = "https://example-project.supabase.co/";
const KEY = "test-service-role-key";
const file = { data: Buffer.from(PDF), contentType: "application/pdf", extension: "pdf" };
const bucketNotFound = { status: 400, body: { statusCode: "404", error: "Bucket not found", message: "Bucket not found" } };
const isUnavailable = (err: unknown) => err instanceof ApiError && err.status === 503 && err.code === "storage_unavailable";

describe("supabaseLicenceStorage", () => {
  test("uploads the file to the private bucket with the server key", async () => {
    const supabase = fakeSupabase([{ status: 200, body: { Key: "licences/user-1/licence.pdf" } }]);
    const storage = supabaseLicenceStorage({ url: URL_, key: KEY, fetch: supabase.fetch });

    assert.equal(await storage.upload("user-1/licence.pdf", file), "licences/user-1/licence.pdf");

    assert.equal(supabase.calls.length, 1);
    const [call] = supabase.calls;
    assert.equal(call.method, "POST");
    assert.equal(call.url, "https://example-project.supabase.co/storage/v1/object/licences/user-1/licence.pdf");
    assert.equal(call.headers.apikey, KEY);
    assert.equal(call.headers.authorization, `Bearer ${KEY}`);
    assert.equal(call.headers["content-type"], "application/pdf");
    assert.equal(call.headers["x-upsert"], "false", "never overwrites a file");
    assert.deepEqual(Buffer.from(call.body as Uint8Array), file.data);
  });

  test("creates the bucket, private, the first time it's missing", async () => {
    const supabase = fakeSupabase([bucketNotFound, { status: 200, body: { name: "licences" } }, { status: 200, body: {} }]);
    const storage = supabaseLicenceStorage({ url: URL_, key: KEY, fetch: supabase.fetch });

    await storage.upload("user-1/licence.pdf", file);

    assert.deepEqual(
      supabase.calls.map((c) => `${c.method} ${c.url.replace("https://example-project.supabase.co/storage/v1", "")}`),
      ["POST /object/licences/user-1/licence.pdf", "POST /bucket", "POST /object/licences/user-1/licence.pdf"],
    );
    const bucket = JSON.parse(supabase.calls[1].body as string);
    assert.equal(bucket.id, "licences");
    assert.equal(bucket.public, false);
    assert.equal(bucket.file_size_limit, MAX_LICENCE_BYTES);
    assert.ok(bucket.allowed_mime_types.includes("application/pdf"));
  });

  test("a bucket another server just created is fine", async () => {
    const supabase = fakeSupabase([
      bucketNotFound,
      { status: 409, body: { error: "Duplicate", message: "The resource already exists" } },
      { status: 200, body: {} },
    ]);
    const storage = supabaseLicenceStorage({ url: URL_, key: KEY, fetch: supabase.fetch });
    assert.equal(await storage.upload("user-1/licence.pdf", file), "licences/user-1/licence.pdf");
  });

  test("a refused upload or an unreachable Supabase is a 503", async () => {
    const refused = fakeSupabase([{ status: 403, body: { message: "signature verification failed" } }]);
    await assert.rejects(supabaseLicenceStorage({ url: URL_, key: KEY, fetch: refused.fetch }).upload("k.pdf", file), isUnavailable);

    const offline = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    await assert.rejects(supabaseLicenceStorage({ url: URL_, key: KEY, fetch: offline }).upload("k.pdf", file), isUnavailable);
  });

  test("removes a file by the path upload returned", async () => {
    const supabase = fakeSupabase([{ status: 200, body: [] }]);
    const storage = supabaseLicenceStorage({ url: URL_, key: KEY, fetch: supabase.fetch });

    await storage.remove("licences/user-1/licence.pdf");

    const [call] = supabase.calls;
    assert.equal(call.method, "DELETE");
    assert.equal(call.url, "https://example-project.supabase.co/storage/v1/object/licences");
    assert.deepEqual(JSON.parse(call.body as string), { prefixes: ["user-1/licence.pdf"] });
  });
});

describe("licenceStorageFromEnv", () => {
  test("production won't start without the Supabase settings", () => {
    assert.throws(() => licenceStorageFromEnv({ NODE_ENV: "production" }));
    assert.throws(() => licenceStorageFromEnv({ NODE_ENV: "production", SUPABASE_URL: URL_ }));
  });

  test("uses Supabase when both settings are there, and memory otherwise", () => {
    const supabase = licenceStorageFromEnv({ SUPABASE_URL: URL_, SUPABASE_SERVICE_ROLE_KEY: KEY });
    assert.equal("files" in supabase, false);
    assert.equal("files" in licenceStorageFromEnv({}), true);
  });
});
