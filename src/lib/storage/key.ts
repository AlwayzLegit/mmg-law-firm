/** The decoded key of a request path, or null when it is not a safe key. */
export function keyFromPath(pathname: string): string | null {
  const prefix = "/media/";
  if (!pathname.startsWith(prefix)) return null;
  const parts = pathname.slice(prefix.length).split("/");
  const out: string[] = [];
  for (const raw of parts) {
    let seg: string;
    try {
      seg = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (
      !seg ||
      seg === "." ||
      seg === ".." ||
      /[\\\0]/.test(seg) ||
      seg.includes("/")
    ) {
      return null;
    }
    out.push(seg);
  }
  return out.join("/");
}
