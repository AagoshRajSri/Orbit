function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function encodeDirectoryMutationTranscript(
  action: string,
  inboxHex: string,
  body: Readonly<Record<string, unknown>>,
  hashHex: (bytes: Uint8Array) => string,
  target = ""
): Uint8Array {
  const fields = Object.fromEntries(Object.entries(body).filter(([key]) => key !== "ownerSigHex"));
  const encoder = new TextEncoder();
  const digest = hashHex(encoder.encode(canonicalJson(fields)));
  return encoder.encode(`Orbit-Dir-Mutation-v1|${action}|${inboxHex}|${target}|${digest}`);
}
