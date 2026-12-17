// Pure logic for the Download All plugin — no SteamClient/React imports, unit-tested.

export interface ProgressInfo { bytes_total: number; bytes_in_progress: number }
export interface UpdateTypeInfo { has_update: boolean; completed_update: boolean; progress?: ProgressInfo[] }
export interface DownloadItem {
  appid: number;
  active: boolean;
  completed: boolean;
  paused: boolean;
  queue_index: number;   // -1 = unqueued, >= 0 = in queue
  deferred_time: number; // > 0 = scheduled for later
  update_type_info?: UpdateTypeInfo[];
  // Set on items synthesized by synthesizeUnlisted (not from the download list).
  unlisted?: boolean;
  size_unknown?: boolean;
}

export type ApiFormat = "legacy" | "steamos38";
export type Mode = "all" | "scheduled" | "size-limit";

// Steam identifies the local machine as remote client "0" (matches
// `downloadsStore.m_ulRemoteClientID`, and what Steam's own UI passes).
export const LOCAL_CLIENT_ID = "0";

export interface Settings {
  mode: Mode;
  maxSizeMB: number;
  autoQueue: boolean;
  autoQueueIntervalMin: number;
}

export const DEFAULTS: Settings = {
  mode: "scheduled",
  maxSizeMB: 5000,
  autoQueue: false,
  autoQueueIntervalMin: 15,
};

// Sum bytes across updates that are pending (has_update and not completed).
export const getTotalBytes = (d: DownloadItem): number => {
  let total = 0;
  for (const info of d.update_type_info || []) {
    if (info.has_update && !info.completed_update) {
      for (const prog of info.progress || []) total += prog.bytes_total || 0;
    }
  }
  return total;
};

// The RegisterForDownloadItems callback shape changed in SteamOS 3.8. Detect by
// checking whether array elements carry `item_data` (the 3.8 per-client wrapper).
//
// `items` is null when the payload says nothing about the local machine. Steam
// sends per-client deltas: an event caused by a *remote* client (another PC or a
// Deck on the account) carries only that client's wrapper, with no entry for the
// local one. That is "no news about us", not "we have no downloads" — treating it
// as an empty list wipes the tracked downloads, and since Steam emits nothing at
// all while downloads are idle, the plugin then stays blind for hours.
export function parseDownloadItems(args: any[]): { items: DownloadItem[] | null; format: ApiFormat } {
  const arr: any[] = Array.isArray(args[1]) ? args[1] : Array.isArray(args[0]) ? args[0] : [];
  if (arr.length > 0 && arr[0].item_data !== undefined) {
    const local = arr.find((e) => e.remote_client_id === LOCAL_CLIENT_ID);
    return { items: local ? (local.item_data as DownloadItem[]) : null, format: "steamos38" };
  }
  return { items: arr as DownloadItem[], format: "legacy" };
}

export interface QueuePlan {
  ops: { appid: number; index: number }[];
  resumeAppId: number | null;
}

const isUnqueued = (d: DownloadItem) => d.queue_index === -1;

// An item is queueable only if it has a pending update. Items can linger in the
// download list with every update_type_info entry inactive (e.g. a game installed
// on another machine) — QueueAppUpdate silently no-ops on those, so selecting them
// re-"queues" phantoms forever. Items without update_type_info (legacy clients)
// can't be judged, so they're kept.
export const hasPendingUpdate = (d: DownloadItem): boolean =>
  !d.update_type_info?.length || d.update_type_info.some((i) => i.has_update && !i.completed_update);

// Which unqueued downloads to enqueue, given the mode, smallest first.
// Items of unknown size can't be checked against the size limit, so that mode
// skips them, and they sort after every item of known size.
export function selectItemsToQueue(downloads: DownloadItem[], settings: Settings): DownloadItem[] {
  let items = downloads.filter(isUnqueued).filter(hasPendingUpdate);
  if (settings.mode === "scheduled") {
    items = items.filter((d) => d.deferred_time > 0);
  } else if (settings.mode === "size-limit") {
    const maxBytes = settings.maxSizeMB * 1024 * 1024;
    items = items.filter((d) => d.deferred_time > 0 && !d.size_unknown && getTotalBytes(d) <= maxBytes);
  }
  const size = (d: DownloadItem) => (d.size_unknown ? Infinity : getTotalBytes(d));
  return [...items].sort((a, b) => size(a) - size(b));
}

// EDisplayStatus values (per @decky/ui's steam-client typings) for an installed
// app with an update Steam knows about. 19 is what the library shows as
// "Update Queued", i.e. a scheduled update.
export const DISPLAY_STATUS_UPDATE_QUEUED = 19;
export const DISPLAY_STATUS_UPDATE_REQUIRED = 20;

// The subset of an appStore overview that unlisted-update detection reads.
export interface AppOverviewLike {
  appid: number;
  per_client_data?: { clientid: string; installed?: boolean; display_status?: number }[];
}
export interface UnlistedCandidate { appid: number; displayStatus: number }
export interface ManifestUpdateInfo { appid: number; bytes: number; scheduled: number }

// Installed apps on this machine with a pending update that Steam has NOT put
// in the local download list. Steam sometimes leaves scheduled updates out of
// that list entirely (seen on the Windows client, Dec 2026), and the list is
// otherwise the plugin's only source, so these would never be queued.
export function findUnlistedCandidates(overviews: AppOverviewLike[], listedAppIds: Set<number>): UnlistedCandidate[] {
  const out: UnlistedCandidate[] = [];
  for (const o of overviews) {
    if (!o || listedAppIds.has(o.appid)) continue;
    const local = o.per_client_data?.find((p) => p.clientid === LOCAL_CLIENT_ID);
    const s = local?.display_status;
    if (local?.installed && (s === DISPLAY_STATUS_UPDATE_QUEUED || s === DISPLAY_STATUS_UPDATE_REQUIRED)) {
      out.push({ appid: o.appid, displayStatus: s });
    }
  }
  return out;
}

// Build download-list-shaped items for the candidates so the normal selection,
// planning and verification apply to them. Size and schedule come from the
// appmanifest (backend); without that, size is unknown, and a queued-status
// app still counts as scheduled.
export function synthesizeUnlisted(candidates: UnlistedCandidate[], info: ManifestUpdateInfo[]): DownloadItem[] {
  const byId = new Map(info.map((i) => [i.appid, i]));
  return candidates.map((c) => {
    const m = byId.get(c.appid);
    const deferred = m && m.scheduled > 0 ? m.scheduled : c.displayStatus === DISPLAY_STATUS_UPDATE_QUEUED ? 1 : 0;
    return {
      appid: c.appid, active: false, completed: false, paused: false,
      queue_index: -1, deferred_time: deferred,
      update_type_info: [{ has_update: true, completed_update: false,
        progress: [{ bytes_total: m?.bytes ?? 0, bytes_in_progress: 0 }] }],
      unlisted: true, size_unknown: !m,
    };
  });
}

export interface QueueVerification { confirmed: number[]; missing: number[] }

// After queueing, check which appids Steam actually accepted. An appid still
// present with queue_index === -1 was NOT queued; one with queue_index >= 0 was.
// An appid absent from the fresh list is counted confirmed — it's no longer a
// pending download (started/finished), which queueing can cause but ignoring can't.
export function verifyQueued(appids: number[], downloads: DownloadItem[]): QueueVerification {
  const byId = new Map(downloads.map((d) => [d.appid, d]));
  const confirmed: number[] = [];
  const missing: number[] = [];
  for (const appid of appids) {
    const d = byId.get(appid);
    (d && d.queue_index === -1 ? missing : confirmed).push(appid);
  }
  return { confirmed, missing };
}

// Queue positions (append below the existing queue) and which appid to resume.
export function planQueueOps(items: DownloadItem[], downloads: DownloadItem[]): QueuePlan {
  const maxQueueIndex = downloads.reduce((m, d) => Math.max(m, d.queue_index), -1);
  const ops = items.map((it, i) => ({ appid: it.appid, index: maxQueueIndex + 1 + i }));
  const resumeAppId = downloads.find((d) => d.queue_index === 0)?.appid ?? items[0]?.appid ?? null;
  return { ops, resumeAppId };
}
