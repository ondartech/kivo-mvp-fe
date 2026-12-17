import { describe, expect, it } from "vitest";

import { buildSignupPayload } from "@/features/auth/api";

describe("AUTH-002 signup request contract", () => {
  it("sends the required identity fields and does not require a phone number", () => {
    const payload = buildSignupPayload({
      firstName: "  Ada ",
      lastName: " Okafor  ",
      email: " ada@example.com ",
      password: "correct horse battery staple",
    });

    expect(payload).toEqual({
      first_name: "Ada",
      last_name: "Okafor",
      email: "ada@example.com",
      password: "correct horse battery staple",
    });
    expect(payload).not.toHaveProperty("phone");
  });

  it("preserves password bytes while trimming user-entered identity strings", () => {
    const password = "  intentionally spaced password  ";
    const payload = buildSignupPayload({
      firstName: "Mary-Jane",
      lastName: "O'Connor",
      email: "user@example.com",
      password,
    });

    expect(payload.password).toBe(password);
    expect(payload.first_name).toBe("Mary-Jane");
    expect(payload.last_name).toBe("O'Connor");
  });
});
