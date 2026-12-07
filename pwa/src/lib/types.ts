export interface VaultConfig {
  version: number;
  kdf: string;
  iterations: number;
  salt: string;
  check: string;
}

export interface VaultQualityVariant {
  label: string;
  width: number;
  height: number;
  bandwidth: number;
  playlistFileId: string;
  hlsKeyBase64?: string;
  segments: Record<string, string>;
}

export interface VaultMangaPage {
  fileId: string;
  mimeType?: string;
}

export interface VaultManifest {
  version: number;
  kind?: "hls" | "direct" | "manga" | "chunked";
  encrypted?: boolean;
  id: string;
  title: string;
  createdAt: string;
  duration: number;
  width?: number;
  height?: number;
  sizeBytes?: number;
  thumbnailFileId?: string;
  spriteFileId?: string;
  playlistFileId?: string;
  directFileId?: string;
  mimeType?: string;
  hlsKeyBase64?: string;
  segments?: Record<string, string>;
  variants?: VaultQualityVariant[];
  pageCount?: number;
  pages?: VaultMangaPage[];
  sourceFileName?: string;
  genres?: string[];
  /** Chunked-upload (large file) support: encrypted parts in order */
  chunkSize?: number;
  chunks?: Array<{ fileId: string; size: number }>;
}

export interface VaultVideoItem {
  id: string;
  folderId: string;
  title: string;
  createdAt: string;
  duration: number;
  width?: number;
  height?: number;
  sizeBytes?: number;
  kind: "hls" | "direct" | "manga";
  encrypted?: boolean;
  manifest?: VaultManifest;
  directFileId?: string;
  mimeType?: string;
  thumbnailFileId?: string;
  thumbnailModifiedTime?: string;
  spriteFileId?: string;
  pageCount?: number;
  sourceFileName?: string;
}

export interface DriveFileEntry {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  createdTime?: string;
  modifiedTime?: string;
  parents?: string[];
}

export interface PlaybackProgress {
  currentTime: number;
  duration: number;
  updatedAt: number;
  playCount?: number;
}

export interface VideoThumbnailEntry {
  fileId: string;
  timeSec: number;
  updatedAt: string;
  autoPicked?: boolean;
}

export interface VideoUserMeta {
  favorite?: boolean;
  addedGenres?: string[];
  removedGenres?: string[];
  thumbnailTimeSec?: number;
  thumbnailUpdatedAt?: string;
  /** true when the thumbnail frame was picked automatically (not by the user) */
  thumbnailAutoPicked?: boolean;
  /** Additional user-saved thumbnails for random card rotation & scene jump */
  extraThumbnails?: VideoThumbnailEntry[];
  extraThumbnailsUpdatedAt?: number;
  updatedAt?: number;
}

export interface CustomGenreDef {
  name: string;
  color: string;
}

export interface SyncedVaultUserData {
  version: number;
  updatedAt: number;
  customGenresUpdatedAt?: number;
  useAutoGenres: boolean;
  customGenres: CustomGenreDef[];
  videoMeta: Record<string, VideoUserMeta>;
  progress?: Record<string, PlaybackProgress>;
  queueIds?: string[];
  queueIndex?: number;
  queueUpdatedAt?: number;
}

export type NavSection = "home" | "genres" | "favorites" | "history" | "files";
export type ViewMode = "grid" | "list";
export type SortMode =
  | "recommended"
  | "random"
  | "newest"
  | "oldest"
  | "title_asc"
  | "title_desc"
  | "duration_desc"
  | "duration_asc"
  | "size_desc"
  | "recent_played";
export type DurationFilter = "all" | "short" | "medium" | "long";
export type QualityFilter = "all" | "hd1080" | "hd720" | "sd";
export type WatchFilter =
  | "all"
  | "unwatched"
  | "in_progress"
  | "watched"
  | "favorites"
  | "uncategorized";
