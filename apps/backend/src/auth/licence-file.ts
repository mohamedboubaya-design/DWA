/** Same limit as the frontend's sign-up form. */
export const MAX_LICENCE_BYTES = 5 * 1024 * 1024;

/** The length of a data URL holding MAX_LICENCE_BYTES, with room for its "data:…;base64," prefix. */
export const MAX_LICENCE_DATA_URL_LENGTH = Math.ceil(MAX_LICENCE_BYTES / 3) * 4 + 200;

export interface LicenceFile {
  data: Buffer;
  contentType: string;
  extension: string;
}

// The type is read from the file's first bytes, not from its name or from
// what the browser claims, so a renamed file can't pass for a PDF.
const TYPES: { contentType: string; extension: string; matches: (b: Buffer) => boolean }[] = [
  {
    contentType: "application/pdf",
    extension: "pdf",
    matches: (b) => b.subarray(0, 5).toString("latin1") === "%PDF-",
  },
  {
    contentType: "image/jpeg",
    extension: "jpg",
    matches: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  },
  {
    contentType: "image/png",
    extension: "png",
    matches: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  },
  {
    contentType: "image/webp",
    extension: "webp",
    matches: (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP",
  },
];

export const LICENCE_CONTENT_TYPES = TYPES.map((t) => t.contentType);

/**
 * Reads the licence document the frontend sends as a data URL
 * ("data:application/pdf;base64,…", what FileReader.readAsDataURL gives).
 */
export function parseLicenceFile(dataUrl: string): { file: LicenceFile } | { error: string } {
  const comma = dataUrl.indexOf(",");
  const header = comma === -1 ? "" : dataUrl.slice(0, comma);
  if (!header.startsWith("data:") || !header.endsWith(";base64")) return { error: "must be a base64 data URL" };

  const base64 = dataUrl.slice(comma + 1);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return { error: "is not valid base64" };

  const data = Buffer.from(base64, "base64");
  if (data.length === 0) return { error: "is empty" };
  if (data.length > MAX_LICENCE_BYTES) return { error: "must be under 5 MB" };

  const type = TYPES.find((t) => t.matches(data));
  if (!type) return { error: "must be a PDF, JPEG, PNG or WebP file" };
  return { file: { data, contentType: type.contentType, extension: type.extension } };
}
