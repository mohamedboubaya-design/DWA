import { ApiError } from "../errors";
import { LICENCE_CONTENT_TYPES, MAX_LICENCE_BYTES, type LicenceFile } from "./licence-file";

/**
 * Where pharmacists' licence documents are kept. In production that is a
 * private Supabase Storage bucket; tests, and local runs without Supabase
 * keys, keep them in memory.
 */
export interface LicenceStorage {
  /** Stores the file under `key` and returns its path ("<bucket>/<key>"), the value for document_storage_path. */
  upload(key: string, file: LicenceFile): Promise<string>;
  /** Deletes a file by the path upload() returned. */
  remove(path: string): Promise<void>;
}

export const LICENCE_BUCKET = "licences";

const unavailable = () => new ApiError(503, "storage_unavailable", "The licence document couldn't be stored; try again in a moment");

/**
 * Supabase Storage through its HTTP API, so no extra package. `key` is the
 * service_role key (or a new sb_secret_ key): it bypasses row-level security,
 * so it must only ever live on the server. The bucket is private: nobody can
 * read a licence without that key.
 */
export function supabaseLicenceStorage(options: {
  url: string;
  key: string;
  bucket?: string;
  fetch?: typeof fetch;
}): LicenceStorage {
  const base = `${options.url.replace(/\/+$/, "")}/storage/v1`;
  const bucket = options.bucket ?? LICENCE_BUCKET;
  const send = options.fetch ?? fetch;

  async function request(method: string, path: string, body: Uint8Array | string, contentType: string) {
    try {
      const res = await send(`${base}${path}`, {
        method,
        // supabase-js sends the key in both headers too.
        headers: { apikey: options.key, authorization: `Bearer ${options.key}`, "content-type": contentType, "x-upsert": "false" },
        body,
      });
      return { ok: res.ok, status: res.status, text: await res.text() };
    } catch (err) {
      console.error(`Supabase Storage: ${method} ${path} failed:`, err);
      throw unavailable();
    }
  }

  function fail(action: string, res: { status: number; text: string }): never {
    console.error(`Supabase Storage: couldn't ${action} (HTTP ${res.status}): ${res.text.slice(0, 300)}`);
    throw unavailable();
  }

  const objectPath = (key: string) => `/object/${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;

  // The bucket is made the first time it's needed, so there's nothing to set up by hand.
  async function createBucket() {
    const res = await request(
      "POST",
      "/bucket",
      JSON.stringify({
        id: bucket,
        name: bucket,
        public: false,
        file_size_limit: MAX_LICENCE_BYTES,
        allowed_mime_types: LICENCE_CONTENT_TYPES,
      }),
      "application/json",
    );
    // Another server may have just created it.
    if (!res.ok && !/already exists/i.test(res.text)) fail("create the licence bucket", res);
  }

  return {
    async upload(key, file) {
      const body = new Uint8Array(file.data);
      let res = await request("POST", objectPath(key), body, file.contentType);
      if (!res.ok && /bucket not found/i.test(res.text)) {
        await createBucket();
        res = await request("POST", objectPath(key), body, file.contentType);
      }
      if (!res.ok) fail("upload a licence document", res);
      return `${bucket}/${key}`;
    },

    async remove(path) {
      const key = path.startsWith(`${bucket}/`) ? path.slice(bucket.length + 1) : path;
      const res = await request("DELETE", `/object/${bucket}`, JSON.stringify({ prefixes: [key] }), "application/json");
      if (!res.ok) fail("delete a licence document", res);
    },
  };
}

/** Keeps files in a Map. For tests, and for local runs without Supabase keys. */
export function memoryLicenceStorage(bucket = LICENCE_BUCKET): LicenceStorage & { files: Map<string, LicenceFile> } {
  const files = new Map<string, LicenceFile>();
  return {
    files,
    async upload(key, file) {
      const path = `${bucket}/${key}`;
      files.set(path, file);
      return path;
    },
    async remove(path) {
      files.delete(path);
    },
  };
}

/**
 * Supabase Storage when SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set.
 * In production the server refuses to start without them; in development the
 * files are kept in memory and lost when the server restarts.
 */
export function licenceStorageFromEnv(env: NodeJS.ProcessEnv = process.env): LicenceStorage {
  const url = env.SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (url && key) return supabaseLicenceStorage({ url, key });
  if (env.NODE_ENV === "production") {
    throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set to store licence documents");
  }
  console.warn("SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is not set; licence documents are kept in memory and lost on restart");
  return memoryLicenceStorage();
}
