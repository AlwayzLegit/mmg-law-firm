import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// OPS-467: staging runs on its own D1 database and media bucket, flipped to d1,
// better-auth and r2. OPS-367 did the same for production with its own database
// and bucket. These tests pin both halves.

type Config = {
  vars?: Record<string, string>;
  d1_databases?: Array<{
    binding: string;
    database_name: string;
    database_id: string;
  }>;
  r2_buckets?: Array<{ binding: string; bucket_name: string }>;
  triggers?: { crons?: string[] };
  env?: Record<string, Omit<Config, "env">>;
};

const wrangler = JSON.parse(
  readFileSync("wrangler.jsonc", "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, ""),
) as Config;

describe("wrangler.jsonc, staging and production (OPS-467)", () => {
  const staging = wrangler.env?.staging;

  it("staging binds its own D1 database as DB and its own media bucket as MEDIA", () => {
    expect(staging?.d1_databases).toEqual([
      {
        binding: "DB",
        database_name: "mmg-law-staging",
        database_id: "ff1cc3aa-4c6e-44b2-9a8a-3a1adb7d78ef",
      },
    ]);
    const media = staging?.r2_buckets?.find((b) => b.binding === "MEDIA");
    expect(media?.bucket_name).toBe("mmg-law-media-staging");
  });

  it("staging flips the three switches", () => {
    expect(staging?.vars).toMatchObject({
      DATA_PROVIDER: "d1",
      AUTH_PROVIDER: "better-auth",
      STORAGE_PROVIDER: "r2",
    });
  });

  it("staging still schedules nothing", () => {
    expect(staging?.triggers?.crons).toEqual([]);
  });

  it("production binds its own D1 database and media bucket and flips the three switches (OPS-367)", () => {
    expect(wrangler.d1_databases).toEqual([
      {
        binding: "DB",
        database_name: "mmg-law-production",
        database_id: "7c63b7eb-1e81-4db8-9f50-052c1ec0f072",
      },
    ]);
    const media = wrangler.r2_buckets?.find((b) => b.binding === "MEDIA");
    expect(media?.bucket_name).toBe("mmg-law-media");
    expect(wrangler.vars).toMatchObject({
      DATA_PROVIDER: "d1",
      AUTH_PROVIDER: "better-auth",
      STORAGE_PROVIDER: "r2",
    });
    // never staging's
    expect(wrangler.d1_databases?.[0]?.database_id).not.toBe(staging?.d1_databases?.[0]?.database_id);
    expect(media?.bucket_name).not.toBe("mmg-law-media-staging");
  });

  it("the deploy workflow takes the build's providers from wrangler.jsonc, per target (OPS-367)", () => {
    const yml = readFileSync(
      ".github/workflows/cloudflare-deploy-target.yml",
      "utf8",
    );
    expect(yml).toContain("run: node scripts/deploy/providers.mjs");
    for (const [key, output] of [
      ["DATA_PROVIDER", "data"],
      ["STORAGE_PROVIDER", "storage"],
      ["BUILD_D1_DATABASE_ID", "d1_id"],
      ["BUILD_D1_DATABASE_NAME", "d1_name"],
    ]) {
      expect(yml).toContain(`${key}: \${{ steps.providers.outputs.${output} }}`);
    }
    // The Cloudflare secrets reach the build only for a target on D1.
    for (const key of ["BUILD_D1_ACCOUNT_ID", "BUILD_D1_API_TOKEN"]) {
      expect(yml).toMatch(
        new RegExp(`${key}: \\$\\{\\{ steps\\.providers\\.outputs\\.data == 'd1' && `),
      );
    }
    // No database id is written into the workflow by hand any more.
    expect(yml).not.toContain("ff1cc3aa-4c6e-44b2-9a8a-3a1adb7d78ef");
    // AUTH_PROVIDER is read per request, so the build must not get it: with it set the
    // prerender of an admin page asks for a DB binding a build does not have
    // (staging run 47749088106).
    expect(yml).not.toMatch(/^\s+AUTH_PROVIDER:/m);
  });
});
