export function roomLease(expired: () => void, options?: { watchOffline?: boolean }): {
  live: () => boolean; dispose: () => void; readonly until: number;
  bind: (end: unknown) => boolean; pong: () => void;
};
export const signaling: string;
export const guestName: (id: string) => string;
export const validId: (id: unknown) => id is string;
export function packet(data: unknown): Record<string, unknown> | null;
export type Link = { close: () => void; signal: (remote?: string) => Promise<string> };
export function direct(scope: string, caller: boolean, ready: (channel: RTCDataChannel) => void, departed: (reason: "route" | "ice" | "channel") => void): Link;
