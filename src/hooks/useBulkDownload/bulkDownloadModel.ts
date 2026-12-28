import type { TFunction } from "i18next";
import type { DownloadErrorKind } from "../../utils/fileDownload";
import { downloadErrorMessage } from "../../utils/fileDownload";
import type {
  BulkDownloadPlan,
  PlannedBulkFile,
} from "../../utils/folderDownload";
import type { DriveItem } from "../../types";
import { isTelegramDriveItem } from "../../utils/telegram";
import { isHhpandaItem } from "../../utils/hhpandaRoot";
import type {
  BulkDownloadSummary,
  BulkFailedItem,
  BulkFileState,
  BulkMessageKind,
} from "./types";

export function newJobId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `bd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function displayPath(planned: PlannedBulkFile): string {
  return [...planned.rootSegments, ...planned.file.destRelativePath].join("/");
}

export function progressItems(states: readonly BulkFileState[]): {
  downloaded: number;
  total: number | undefined;
  done: boolean;
}[] {
  return states.map((state) => ({
    downloaded: state.downloaded,
    total: state.total,
    done: state.status === "done",
  }));
}

export function buildSummaryValue(args: {
  wasAborted: boolean;
  fatalKind: DownloadErrorKind | null;
  states: readonly BulkFileState[];
  plan: BulkDownloadPlan | null;
  t: TFunction;
}): BulkDownloadSummary {
  const { wasAborted, fatalKind, states, plan, t } = args;
  const cancelled = wasAborted && fatalKind === null;
  const failed: BulkFailedItem[] = states
    .filter((state) => state.status === "failed")
    .map((state) => ({
      name: displayPath(state.planned),
      reason: state.errorMessage ?? t("menu.download_failed"),
    }));
  // Files gone from Drive never reached the queue: they count as failed
  // in the summary so the toast never claims a clean run.
  if (plan) {
    for (const item of plan.unavailable) {
      failed.push({
        name: item.name,
        reason: downloadErrorMessage(item.kind, t) ?? t("menu.download_failed"),
      });
    }
  }
  const completed = states.filter((state) => state.status === "done").length;
  const skipped = plan?.skipped.length ?? 0;
  // `total` counts every file the job was asked for: queued files plus
  // the unavailable ones that never queued.
  const total = states.length + (plan?.unavailable.length ?? 0);
  return {
    completed,
    total,
    failed,
    skipped,
    cancelled,
    fatalKind: fatalKind ?? undefined,
  };
}

export function resolveOutcomeToast(args: {
  cancelled: boolean;
  fatalKind: DownloadErrorKind | null;
  failedCount: number;
  skipped: number;
  completed: number;
  total: number;
  dir: string;
  t: TFunction;
}): { kind: BulkMessageKind; message: string } {
  const {
    cancelled,
    fatalKind,
    failedCount,
    skipped,
    completed,
    total,
    dir,
    t,
  } = args;
  if (cancelled) {
    return { kind: "info", message: t("menu.bulk_download_cancelled") };
  }
  if (fatalKind) {
    return {
      kind: "error",
      message: downloadErrorMessage(fatalKind, t) ?? t("menu.download_failed"),
    };
  }
  if (failedCount > 0) {
    return {
      kind: "error",
      message: t("menu.bulk_download_done_partial", {
        completed,
        total,
        failed: failedCount,
        skipped,
        count: total,
      }),
    };
  }
  if (skipped > 0) {
    // Everything downloadable finished; the skipped items (native Docs,
    // no permission) were reported, not failed — still a success toast.
    return {
      kind: "success",
      message: t("menu.bulk_download_done_partial", {
        completed,
        total,
        failed: failedCount,
        skipped,
        count: total,
      }),
    };
  }
  return {
    kind: "success",
    message: t("menu.bulk_download_done", {
      completed,
      total,
      dir,
      count: total,
    }),
  };
}

export function hasDriveItems(items: readonly DriveItem[]): boolean {
  return items.some(
    (item) => !isTelegramDriveItem(item) && !isHhpandaItem(item),
  );
}

export function isTelegramOnlyWithoutTrack(
  items: readonly DriveItem[],
): boolean {
  return (
    items.length > 0 &&
    !hasDriveItems(items) &&
    items.every(
      (item) => isTelegramDriveItem(item) && item.trackInfo === undefined,
    )
  );
}

export function requiresTokenForPlan(plan: BulkDownloadPlan): boolean {
  return plan.files.some((file) => file.file.telegram === undefined);
}
