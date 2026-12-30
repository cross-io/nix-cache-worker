export function toHex(bytes: ArrayBuffer | Uint8Array): string {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function hashStream(stream: ReadableStream<Uint8Array>): Promise<{ sha256: string; size: number }> {
  const digest = new crypto.DigestStream("SHA-256");
  await stream.pipeTo(digest);
  return { sha256: toHex(await digest.digest), size: Number(digest.bytesWritten) };
}
