import "server-only";

import { authenticateApi, json } from "@/lib/api/auth";
import {
  deleteImage,
  IMAGE_BUCKET,
  logImageAudit,
} from "@/lib/api/images";
import { getMediaStore } from "@/lib/storage/provider";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ name: string }> };

// Object keys are flat (no slashes) and URL-encoded in the path segment.
function decodeName(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** GET /api/admin/images/:name — public URL + metadata for one object. */
export async function GET(req: Request, ctx: Ctx): Promise<Response> {
  const auth = await authenticateApi(req, ["images:read"]);
  if (!auth.ok) return auth.response;
  const name = decodeName((await ctx.params).name);

  const store = getMediaStore();
  const { file, error } = await store.head(IMAGE_BUCKET, name);
  if (error) return json(500, { error });
  if (!file) return json(404, { error: "Image not found." });

  return json(200, {
    image: {
      name,
      url: store.publicUrl(IMAGE_BUCKET, name),
      size: file.size,
      created_at: file.createdAt,
    },
  });
}

/** DELETE /api/admin/images/:name — remove one object. */
export async function DELETE(req: Request, ctx: Ctx): Promise<Response> {
  const auth = await authenticateApi(req, ["images:write"]);
  if (!auth.ok) return auth.response;
  const name = decodeName((await ctx.params).name);
  if (!name) return json(400, { error: "Missing image name." });

  const result = await deleteImage(name);
  if (!result.ok) return json(500, { error: result.error });

  await logImageAudit("delete", { name }, auth.principal);
  return json(200, { deleted: true, name });
}
