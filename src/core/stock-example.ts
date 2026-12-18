type Count = number | null | undefined | "";

export const before = (n: Count) => n || "unknown";
export const after = (n: Count) => n ?? "unknown";
export const inputs = [7, 0, null, undefined, ""] as const;
