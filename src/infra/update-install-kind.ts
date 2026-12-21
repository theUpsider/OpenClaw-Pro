export const UPDATE_CHANNELS = ["stable", "extended-stable", "beta", "dev"] as const;
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];

export type UpdateInstallKind = "git" | "package" | "immutable" | "unknown" | "host";
