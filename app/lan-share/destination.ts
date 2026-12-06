export type Destination = {
  writer: FileSystemWritableFileStream;
  temporary?: { directory: FileSystemDirectoryHandle; handle: FileSystemFileHandle };
};

export function canChooseDestination() {
  return typeof window !== "undefined" && typeof window.showSaveFilePicker === "function";
}

export async function openDestination(name: string): Promise<Destination> {
  if (canChooseDestination()) {
    const handle = await window.showSaveFilePicker({ suggestedName: name });
    return { writer: await handle.createWritable() };
  }
  const directory = await navigator.storage.getDirectory();
  const handle = await directory.getFileHandle(`tablesend-${crypto.randomUUID()}.part`, { create: true });
  try {
    return { writer: await handle.createWritable(), temporary: { directory, handle } };
  } catch (error) {
    await directory.removeEntry(handle.name).catch(() => {});
    throw error;
  }
}

export async function discardDestination(destination: Destination) {
  await destination.writer.abort().catch(() => {});
  const { temporary } = destination;
  if (temporary) await temporary.directory.removeEntry(temporary.handle.name).catch(() => {});
}
