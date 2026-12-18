const encoder = new TextEncoder();

// File.name is one basename, never a path or an instruction to open a file.
// Do not normalize, trim, case-fold, truncate, or replace the extension.
export function validBasename(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 255 &&
    value !== "." && value !== ".." && !/[\/\\\p{Cc}\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(value);
}

export function activeBasename(name: string) {
  // A Windows picker may drop a trailing dot/space, making a previously
  // disguised active extension effective. Do not depend on OS sanitization.
  return /\.(exe|bat|cmd|com|ps1|scr|msi|lnk|url|desktop|sh|command|app|dmg|pkg|js|vbs|hta|html?|svg|xhtml|webloc|reg|jar|apk)$/i.test(name.replace(/[. ]+$/, ""));
}

export function suggestedBasename(original: string, platform = typeof navigator === "undefined" ? "" : navigator.platform) {
  // Always display original separately. Adjust only an unsupported Windows
  // name or an active suffix, and explain the different suggestion in the UI.
  let name = original;
  if (/^win/i.test(platform)) {
    name = name.replace(/[<>:"|?*]/g, "_").replace(/[. ]+$/g, "") || "_";
    if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name)) name = "_" + name;
  }
  if (!activeBasename(original) && !activeBasename(name)) return name;
  // Leave space for the explicit safety suffix even for a full-size basename.
  const chars = Array.from(name);
  while (encoder.encode(chars.join("")).length > 246) chars.pop();
  return chars.join("") + ".download";
}
