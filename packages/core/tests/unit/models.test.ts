import { describe, expect, it } from "vitest";
import { type EmbeddingIdentity, identityToString, parseIdentityString } from "../../src/models.js";

describe("parseIdentityString (#588)", () => {
  it("round-trips identityToString", () => {
    const cases: EmbeddingIdentity[] = [
      {
        provider: "huggingface-transformers",
        model: "Xenova/all-MiniLM-L6-v2",
        dimension: 384,
        normalize: true,
      },
      { provider: "fake", model: "hash", dimension: 16, normalize: false },
      // The parser rejoins the middle fields, so a `|` in a model id survives.
      { provider: "p", model: "odd|model|name", dimension: 7, normalize: true },
    ];
    for (const identity of cases) {
      expect(parseIdentityString(identityToString(identity))).toEqual(identity);
    }
  });

  it("rejects malformed strings", () => {
    for (const bad of [
      "",
      "provider",
      "p|m|d=384",
      "p|m|384|n=1",
      "p|m|d=|n=1",
      "p|m|d=0|n=1",
      "p|m|d=-3|n=1",
      "p|m|d=3.5|n=1",
      "p|m|d=384|n=2",
      "p|m|d=384|normalize",
      "|m|d=384|n=1",
      "p||d=384|n=1",
    ]) {
      expect(parseIdentityString(bad), bad).toBeNull();
    }
  });
});
