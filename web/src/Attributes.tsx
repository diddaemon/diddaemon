import React from "react";
import type { Directory } from "../../src/client/credentials.ts";

/** "mailingAddress.streetAddress" reads "Street address". */
export function fieldLabel(field: string): string {
  const words = field.split(".").at(-1)!.replace(/([A-Z])/g, " $1").toLowerCase();
  return words[0].toUpperCase() + words.slice(1);
}

/** An attribute section as dot paths and values. */
function flatten(value: Record<string, unknown>, prefix = ""): [string, string][] {
  return Object.entries(value).flatMap(([key, item]) =>
    item && typeof item === "object"
      ? flatten(item as Record<string, unknown>, `${prefix}${key}.`)
      : [[`${prefix}${key}`, String(item)] as [string, string]]
  );
}

/** Build the nested attribute section from dot-path form fields. */
export function nest(values: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [path, value] of Object.entries(values)) {
    const keys = path.split(".");
    let at = out;
    for (const key of keys.slice(0, -1)) at = (at[key] ??= {}) as Record<string, unknown>;
    at[keys.at(-1)!] = value;
  }
  return out;
}

export function Attributes({ attributes }: { attributes: Record<string, unknown> }) {
  return (
    <dl className="attrs">
      {flatten(attributes).map(([field, value]) => (
        <div key={field}>
          <dt>{fieldLabel(field)}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Names from the directory, falling back to the identifier. */
export function namer(directory: Directory | null) {
  return {
    participant: (aid: string) => directory?.participants.find((p) => p.aid === aid)?.name ?? aid,
    schema: (said: string) => directory?.schemas.find((s) => s.said === said)?.title ?? said,
  };
}
