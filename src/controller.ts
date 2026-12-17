import { callable, toaster } from "@decky/api";
import { logger } from "./logger";
import {
  DEFAULTS, findUnlistedCandidates, getTotalBytes, parseDownloadItems, planQueueOps, selectItemsToQueue,
  synthesizeUnlisted, verifyQueued,
  type ApiFormat, type AppOverviewLike, type DownloadItem, type ManifestUpdateInfo, type Settings,
} from "./lib/downloads";

const getUpdateInfo = callable<[appids: number[]],
  { ok: true; items: ManifestUpdateInfo[] } | { ok: false; code: string; message: string }>("get_update_info");

const STORAGE_KEY = "download-all-settings";

const loadSettings = (): Settings => {
  try {
    const s = localStorage.getItem(STORAGE_KEY);
    return s ? { ...DEFAULTS, ...JSON.parse(s) } : DEFAULTS;
  } catch { return DEFAULTS; }
};

// Module-scope state — persists for the plugin's lifetime, independent of the QAM panel.
let settings: Settings = loadSettings();
let downloads: DownloadItem[] = [];
let listedAppIds = new Set<number>(); // every local download-list appid, completed included
let unlisted: DownloadItem[] = [];    // pending updates Steam left out of the download list
const manifestInfo = new Map<number, ManifestUpdateInfo>(); // appmanifest cache, by appid
let format: ApiFormat = "legacy";
let lastRun: { at: number; count: number } | null = null;
let reg: { unregister(): void } | null = null;
let timer: number | null = null;
let loggedArity = false;
let disposed = false;      // set in dispose(); stops in-flight runQueue continuations
let snapshotGen = 0;       // bumped on every RegisterForDownloadItems callback

// Verification pending for queued appids. Overlapping runs within the verify window
// MERGE into one pending verification (appids unioned, silence only if every run
// was silent, gen from the latest run) — clobbering would drop the earlier run's
// failure toast and under-count lastRun.
let verifyTimer: number | null = null;
let pendingVerify: { appids: Set<number>; silent: boolean; gen: number } | null = null;
const listeners = new Set<() => void>();

const notify = () => listeners.forEach((fn) => fn());

// The download list plus synthesized items for updates Steam didn't list.
const allItems = () => [...downloads, ...unlisted];

export const getState = () => ({ settings, downloads: allItems(), lastRun });

const localOverviews = (): AppOverviewLike[] => {
  const map = (window.appStore as any)?.m_mapApps;
  return map && typeof map.values === "function" ? [...map.values()] : [];
};

// Re-detect unlisted pending updates. Sizes come from the backend (appmanifest),
// fetched only for appids not already cached unless forced: download-list
// events fire constantly while something downloads.
async function refreshUnlisted(force: boolean) {
  const cands = findUnlistedCandidates(localOverviews(), listedAppIds);
  if (force) manifestInfo.clear();
  const missing = cands.map((c) => c.appid).filter((id) => !manifestInfo.has(id));
  if (missing.length > 0) {
    try {
      const r = await getUpdateInfo(missing);
      if (r.ok) r.items.forEach((i) => manifestInfo.set(i.appid, i));
      else logger.warn(`get_update_info failed: ${r.code} ${r.message}`);
    } catch (e) {
      logger.warn(`get_update_info rejected: ${e}`);
    }
  }
  if (disposed) return;
  unlisted = synthesizeUnlisted(cands, [...manifestInfo.values()]);
  notify();
}
export const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };

export function updateSettings(partial: Partial<Settings>) {
  settings = { ...settings, ...partial };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  reschedule();
  notify();
}

// Apply the current mode to the tracked downloads and enqueue via SteamClient.
// The SteamClient methods are fire-and-forget with no documented return value,
// so success is verified against the next downloads snapshot rather than assumed:
// lastRun only reflects appids whose queue_index actually moved off -1.
export async function runQueue({ silent }: { silent: boolean }) {
  await refreshUnlisted(true);
  if (disposed) return;
  const all = allItems();
  const items = selectItemsToQueue(all, settings);
  if (items.length === 0) {
    logger.info(`runQueue: nothing to queue (mode=${settings.mode}, silent=${silent})`);
    if (!silent) toaster.toast({ title: "Download All", body: "No downloads to queue" });
    return;
  }
  const { ops, resumeAppId } = planQueueOps(items, all);
  const dl = SteamClient.Downloads as any;
  if (!loggedArity) {
    loggedArity = true;
    logger.info(`API arity: QueueAppUpdate.length=${dl.QueueAppUpdate?.length}, SetQueueIndex.length=${dl.SetQueueIndex?.length}, ResumeAppUpdate.length=${dl.ResumeAppUpdate?.length}`);
  }
  logger.info(`runQueue: queueing ${ops.length} (mode=${settings.mode}, format=${format}, silent=${silent})`);
  for (const op of ops) {
    const name = window.appStore?.GetAppOverviewByAppID(op.appid)?.display_name ?? op.appid;
    const it = items.find((i) => i.appid === op.appid)!;
    const size = it.size_unknown ? "size unknown" : `${(getTotalBytes(it) / 1048576).toFixed(1)} MB`;
    logger.info(`  queue ${name} (${op.appid}) @${op.index}, ${size}${it.unlisted ? ", not in Steam's download list" : ""}`);
    try {
      // Await in case these return promises — a rejection would otherwise vanish.
      if (format === "steamos38") {
        await dl.QueueAppUpdate(op.appid, "0");
        await dl.SetQueueIndex(op.appid, op.index, "0");
      } else {
        await dl.QueueAppUpdate(op.appid);
        await dl.SetQueueIndex(op.appid, op.index);
      }
    } catch (e) {
      logger.error(`  queue ${op.appid} rejected: ${e}`);
    }
  }
  try {
    if (resumeAppId !== null) {
      if (format === "steamos38") await dl.ResumeAppUpdate(resumeAppId, "0");
      else await dl.ResumeAppUpdate(resumeAppId);
    }
  } catch (e) {
    logger.error(`  resume ${resumeAppId} rejected: ${e}`);
  }
  if (disposed) return; // plugin torn down while we were awaiting — don't re-arm anything
  // Steam's item events can lag far behind the calls (a large download spends
  // minutes preallocating before anything changes state), so verification is
  // two-stage: the listener early-confirms as soon as a fresh snapshot shows
  // every appid queued, and a 30s timer delivers the final verdict otherwise.
  pendingVerify = {
    appids: new Set([...(pendingVerify?.appids ?? []), ...ops.map((o) => o.appid)]),
    silent: silent && (pendingVerify?.silent ?? true),
    gen: snapshotGen,
  };
  if (verifyTimer !== null) window.clearTimeout(verifyTimer);
  verifyTimer = window.setTimeout(() => finishVerify(false), 30_000);
  if (!silent) toaster.toast({ title: "Download All", body: `Queueing ${ops.length} download${ops.length !== 1 ? "s" : ""} (smallest first)` });
  notify();
}

// Resolve the pending verification. earlyConfirm = called from the listener on a
// fresh snapshot: only settle if everything confirmed; otherwise keep waiting for
// the 30s deadline (Steam may just not have applied the queue ops yet).
function finishVerify(earlyConfirm: boolean) {
  const v = pendingVerify;
  if (!v || disposed) return;
  const ids = [...v.appids];
  const inconclusive = snapshotGen === v.gen
    ? "no downloads update within 30s"
    : downloads.length === 0 ? "empty downloads snapshot" : null;
  // An unlisted appid Steam ignored stays absent from the list, which
  // verifyQueued would count as confirmed. Checking against the apps that are
  // still unlisted-pending right now makes it count as missing instead.
  const stillUnlisted = synthesizeUnlisted(findUnlistedCandidates(localOverviews(), listedAppIds), []);
  const result = inconclusive ? null : verifyQueued(ids, [...downloads, ...stillUnlisted]);
  if (earlyConfirm && (result === null || result.missing.length > 0)) return; // not settled yet
  pendingVerify = null;
  if (verifyTimer !== null) { window.clearTimeout(verifyTimer); verifyTimer = null; }
  if (result === null) {
    logger.info(`runQueue verify: inconclusive — ${inconclusive} (queued: ${ids.join(", ")})`);
    // A button press should always resolve to visible feedback.
    if (!v.silent) toaster.toast({ title: "Download All", body: "Couldn't confirm downloads were queued — check Decky log" });
    return;
  }
  const { confirmed, missing } = result;
  logger.info(`runQueue verify: ${confirmed.length}/${ids.length} confirmed queued${missing.length ? `, still unqueued: ${missing.join(", ")}` : ""}`);
  if (confirmed.length > 0) lastRun = { at: Date.now(), count: confirmed.length };
  if (!v.silent && missing.length > 0) {
    toaster.toast({ title: "Download All", body: `${missing.length} download${missing.length !== 1 ? "s" : ""} failed to queue — check Decky log` });
  }
  notify();
}

function stopTimer() { if (timer !== null) { window.clearInterval(timer); timer = null; } }
function reschedule() {
  stopTimer();
  if (settings.autoQueue) {
    const ms = Math.max(1, settings.autoQueueIntervalMin) * 60_000;
    timer = window.setInterval(() => { runQueue({ silent: true }).catch((e) => logger.error(`auto-queue tick failed: ${e}`)); }, ms);
    logger.info(`auto-queue timer started: every ${settings.autoQueueIntervalMin} min`);
  }
}

export function init() {
  disposed = false;
  reg = SteamClient.Downloads.RegisterForDownloadItems((...args: any[]) => {
    const parsed = parseDownloadItems(args);
    format = parsed.format;
    // null = this delta was about another machine only; keep what we already know.
    if (parsed.items === null) return;
    downloads = parsed.items.filter((d) => !d.completed);
    listedAppIds = new Set(parsed.items.map((d) => d.appid));
    snapshotGen++;
    finishVerify(true); // early-confirm a pending verification if all appids now queued
    notify();
    refreshUnlisted(false).catch((e) => logger.error(`refreshUnlisted failed: ${e}`));
  });
  reschedule();
  logger.info("controller initialized");
}

export function dispose() {
  disposed = true;
  stopTimer();
  if (verifyTimer !== null) { window.clearTimeout(verifyTimer); verifyTimer = null; }
  pendingVerify = null;
  reg?.unregister();
  reg = null;
  unlisted = [];
  manifestInfo.clear();
  listeners.clear();
}
