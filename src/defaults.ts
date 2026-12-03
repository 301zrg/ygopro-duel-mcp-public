const COMMUNITY_HOST = "121.4.34.71";
const DEFAULT_PORT = 7911;

export function resolveRoom({ host, port, room = "" }: { host?: string; port?: number; room?: string }) {
  // Existing local clients commonly supply only the dynamically allocated port.
  host ??= port === undefined ? COMMUNITY_HOST : "127.0.0.1";
  port ??= DEFAULT_PORT;
  const shortcut = room.trim().toUpperCase();
  if (host === COMMUNITY_HOST && (
    ["", "S", "M", "T", "TT"].includes(shortcut) || shortcut.startsWith("AI")
  )) {
    throw new Error("Enter a named ordinary room on the community server. Create it in your YGOPro client first.");
  }
  return { host, port, room };
}
