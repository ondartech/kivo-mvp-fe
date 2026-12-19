import { describe, expect, it, vi } from "vitest";

import type { BffSessionStore, BffCredentialProtector } from "@/lib/server/bff/session-contract";
import { createBffRuntime } from "@/lib/server/bff/runtime";

function validDependencies() {
  const store: BffSessionStore & { admitDispatch: ReturnType<typeof vi.fn> } = {
    create: vi.fn(),
    findActiveByDigest: vi.fn(),
    replaceCredentials: vi.fn(),
    touch: vi.fn(),
    revoke: vi.fn(),
    admitDispatch: vi.fn(),
  };
  const protector: BffCredentialProtector = {
    seal: vi.fn(),
    open: vi.fn(),
  };
  return { store, protector, lookupKey: Buffer.alloc(32, 0x5a) };
}

describe("BFF runtime composition", () => {
  it("rejects missing or undersized dependency material before exposing a runtime", () => {
    expect(() => createBffRuntime(undefined as never)).toThrow(
      "BFF runtime dependencies are incomplete",
    );
    expect(() =>
      createBffRuntime({
        ...validDependencies(),
        lookupKey: Buffer.alloc(31),
      }),
    ).toThrow("BFF runtime dependencies are incomplete");
  });

  it("creates an immutable facade over explicitly supplied adapters", () => {
    const dependencies = validDependencies();
    const runtime = createBffRuntime(dependencies);

    expect(Object.isFrozen(runtime)).toBe(true);
    expect(typeof runtime.createSession).toBe("function");
    expect(typeof runtime.resolveSession).toBe("function");
    expect(typeof runtime.revokeSession).toBe("function");
    expect(typeof runtime.dispatch).toBe("function");
  });

  it("does not silently substitute process-local or implicit adapters", () => {
    const dependencies = validDependencies();
    const runtime = createBffRuntime(dependencies);

    expect(runtime).toBeDefined();
    expect(dependencies.store.create).not.toHaveBeenCalled();
    expect(dependencies.store.admitDispatch).not.toHaveBeenCalled();
  });
});
