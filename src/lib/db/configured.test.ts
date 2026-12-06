import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  supabase: false,
  env: {} as Record<string, string>,
}));
vi.mock("@/lib/supabase/server", () => ({
  isSupabaseConfigured: () => state.supabase,
}));
vi.mock("@/lib/env", () => ({ env: state.env }));

import { isDataConfigured, isServiceDataConfigured } from "./configured";

// MMG-9: the "is there a data store" test must be true in D1 mode with no
// Supabase variable at all, which is the end state of the move off Supabase.
describe("isDataConfigured", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    state.supabase = false;
    delete state.env.SUPABASE_SERVICE_ROLE_KEY;
  });

  it("is false with no provider switch and no Supabase variables", () => {
    vi.stubEnv("DATA_PROVIDER", "");
    expect(isDataConfigured()).toBe(false);
    expect(isServiceDataConfigured()).toBe(false);
  });

  it("is true in D1 mode with no Supabase variables", () => {
    vi.stubEnv("DATA_PROVIDER", "d1");
    expect(isDataConfigured()).toBe(true);
    expect(isServiceDataConfigured()).toBe(true);
  });

  it("follows the Supabase variables in Supabase mode", () => {
    vi.stubEnv("DATA_PROVIDER", "");
    state.supabase = true;
    expect(isDataConfigured()).toBe(true);
    // The service client also needs its key.
    expect(isServiceDataConfigured()).toBe(false);
    state.env.SUPABASE_SERVICE_ROLE_KEY = "unit-test-only";
    expect(isServiceDataConfigured()).toBe(true);
  });
});
