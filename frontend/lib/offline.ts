export interface OfflineChapter {
  key: string;
  documentId: string;
  page: number;
  title: string;
  blob: Blob;
  savedAt: number;
}

const DB_NAME = "shaberu-offline";
const STORE = "chapters";
const VERSION = 1;

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("Offline storage is not available in this browser."));
      return;
    }
    const request = indexedDB.open(DB_NAME, VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE)) {
        database.createObjectStore(STORE, { keyPath: "key" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("Could not open offline storage."));
  });
}

function chapterKey(documentId: string, page: number): string {
  return `${documentId}:${page}`;
}

export async function saveOfflineChapter(
  documentId: string,
  page: number,
  blob: Blob,
  title: string,
): Promise<void> {
  const database = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(STORE, "readwrite");
    transaction.objectStore(STORE).put({
      key: chapterKey(documentId, page),
      documentId,
      page,
      title,
      blob,
      savedAt: Date.now(),
    } satisfies OfflineChapter);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("Could not save offline audio."));
  });
  database.close();
}

export async function getOfflineChapter(
  documentId: string,
  page: number,
): Promise<OfflineChapter | null> {
  const database = await openDatabase();
  const result = await new Promise<OfflineChapter | null>((resolve, reject) => {
    const transaction = database.transaction(STORE, "readonly");
    const request = transaction.objectStore(STORE).get(chapterKey(documentId, page));
    request.onsuccess = () => resolve((request.result as OfflineChapter | undefined) ?? null);
    request.onerror = () =>
      reject(request.error ?? new Error("Could not read offline audio."));
  });
  database.close();
  return result;
}

export async function listOfflinePages(documentId: string): Promise<number[]> {
  const database = await openDatabase();
  const chapters = await new Promise<OfflineChapter[]>((resolve, reject) => {
    const transaction = database.transaction(STORE, "readonly");
    const request = transaction.objectStore(STORE).getAll();
    request.onsuccess = () => resolve((request.result as OfflineChapter[]) ?? []);
    request.onerror = () =>
      reject(request.error ?? new Error("Could not read offline audio."));
  });
  database.close();
  return chapters
    .filter((chapter) => chapter.documentId === documentId)
    .map((chapter) => chapter.page)
    .sort((left, right) => left - right);
}

export async function removeOfflineChapter(
  documentId: string,
  page: number,
): Promise<void> {
  const database = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(STORE, "readwrite");
    transaction.objectStore(STORE).delete(chapterKey(documentId, page));
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("Could not delete offline audio."));
  });
  database.close();
}
