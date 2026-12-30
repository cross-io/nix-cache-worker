import { describe, expect, it } from "vitest";
import { hashStream } from "../src/domain/sha256";

function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });
}

describe("streaming SHA-256", () => {
  it("matches the standard empty digest", async () => {
    expect(await hashStream(streamOf())).toEqual({ sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", size: 0 });
  });

  it("matches the standard abc digest across chunks", async () => {
    expect(await hashStream(streamOf("a", "bc"))).toEqual({ sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", size: 3 });
  });
});
