/** All device paths are absolute under /sdcard. Timestamps use Unix milliseconds. */
export interface PhoneEntry {
  name: string;
  directory: boolean;
  size: number;
  modified: number;
}

export interface TransferProgress {
  name: string;
  completed: number;
  total: number;
  bytes?: number;
  totalBytes?: number;
}

export interface TransferResult {
  completed: number;
  errors: string[];
}

export interface UploadResult extends TransferResult {
  /** Final top-level names on the phone, including any conflict suffix. */
  names: string[];
}

export type DownloadResult = TransferResult;

export interface DownloadEntry extends Omit<PhoneEntry, "name"> {
  remote: string;
  relative: string;
}

export interface PhoneFilesApi {
  device(): Promise<string>;
  list(path: string): Promise<PhoneEntry[]>;
  upload(path: string, files: File[]): Promise<UploadResult>;
  save(paths: string[]): Promise<(TransferResult & { directory: string }) | null>;
  openFolder(): Promise<void>;
  onProgress(callback: (progress: TransferProgress) => void): () => void;
}
