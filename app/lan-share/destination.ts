export type Destination = {
  handle: FileSystemFileHandle;
  writer: FileSystemWritableFileStream;
  temporary?: FileSystemDirectoryHandle;
};

export function canChooseDestination() {
  return typeof window !== "undefined" && typeof window.showSaveFilePicker === "function";
}

export async function openDestination(name: string): Promise<Destination> {
  if (canChooseDestination()) {
    const handle = await window.showSaveFilePicker({ suggestedName: name });
    return { handle, writer: await handle.createWritable() };
  }
  return openTemporaryDestination();
}

export async function openTemporaryDestination(): Promise<Destination> {
  const directory = await navigator.storage.getDirectory();
  const handle = await directory.getFileHandle(`tablesend-${crypto.randomUUID()}.part`, { create: true });
  try {
    return { handle, writer: await handle.createWritable(), temporary: directory };
  } catch (error) {
    await directory.removeEntry(handle.name).catch(() => {});
    throw error;
  }
}

export async function discardDestination(destination: Destination) {
  await destination.writer.abort().catch(() => {});
  const { temporary } = destination;
  if (temporary) await temporary.removeEntry(destination.handle.name).catch(() => {});
}
