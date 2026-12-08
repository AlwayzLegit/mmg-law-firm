import { describe, expect, it } from "vitest";

import { supabaseHost } from "./host";

// Audit MMG-L7: the image optimizer and the CSP name this project only.
describe("supabaseHost", () => {
  it("reads the host of an https project URL", () => {
    expect(supabaseHost("https://abcdefgh.supabase.co")).toBe("abcdefgh.supabase.co");
    expect(supabaseHost("https://abcdefgh.supabase.co/")).toBe("abcdefgh.supabase.co");
  });

  it("is null when the URL is missing, not https, or not a URL", () => {
    expect(supabaseHost("")).toBeNull();
    expect(supabaseHost("http://abcdefgh.supabase.co")).toBeNull();
    expect(supabaseHost("not a url")).toBeNull();
  });
});
