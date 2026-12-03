import QRCode from "qrcode";

export function readQrPath(path: string): { text: string; malformed: boolean } {
  const prefix = ["/tools/qrcode/", "/qrcode/"].find((prefix) => path.startsWith(prefix));
  if (!prefix) return { text: "", malformed: false };
  try {
    return { text: decodeURIComponent(path.slice(prefix.length)), malformed: false };
  } catch {
    return { text: "", malformed: true };
  }
}

export function makeQr(text: string) {
  const { modules } = QRCode.create(text, { errorCorrectionLevel: "M" });
  const quiet = 4;
  const commands: string[] = [];
  for (let row = 0; row < modules.size; row++) {
    for (let col = 0; col < modules.size;) {
      if (!modules.get(row, col)) {
        col++;
        continue;
      }
      const start = col++;
      while (col < modules.size && modules.get(row, col)) col++;
      const width = col - start;
      commands.push(`M${start + quiet} ${row + quiet}h${width}v1h-${width}z`);
    }
  }
  return { size: modules.size + quiet * 2, path: commands.join("") };
}
