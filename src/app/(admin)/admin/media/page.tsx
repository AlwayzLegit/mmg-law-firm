import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { getMediaStore, MEDIA_BUCKET } from "@/lib/storage/provider";

import MediaManager, { type MediaItem } from "./media-manager";
import { requireAdmin } from "@/lib/auth/require-admin";

export const dynamic = "force-dynamic";

const BUCKET = MEDIA_BUCKET;

export default async function MediaPage() {
  await requireAdmin();
  const store = getMediaStore();
  const { files, error } = await store.list(BUCKET, {
    limit: 200,
    offset: 0,
    order: "newest",
  });

  const items: MediaItem[] = files.map((f) => ({
    name: f.name,
    url: store.publicUrl(BUCKET, f.name),
    createdAt: f.createdAt,
    bytes: f.size,
  }));

  return (
    <div>
      <h1 className="font-display text-2xl font-medium tracking-tight">
        Media
      </h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Upload images and copy their URLs for hero images and post artwork.
      </p>

      <Card className="mt-6">
        <CardHeader>
          <CardTitle className="text-base">
            {items.length} {items.length === 1 ? "image" : "images"}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {error ? (
            <p className="text-sm text-destructive">{error}</p>
          ) : (
            <MediaManager items={items} />
          )}
        </CardContent>
      </Card>
    </div>
  );
}
