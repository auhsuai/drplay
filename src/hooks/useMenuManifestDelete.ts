import { useRef, useState } from "react";
import type { TFunction } from "i18next";
import type { Track } from "../types";
import { db } from "../db/db";
import { getActiveAccountId } from "../utils/activeAccount";
import { captureError } from "../utils/errorLog";
import { showErrorToast, showSuccessToast } from "../utils/simpleToast";
import { normalizeTelegramError } from "../utils/telegram";
import { parseTelegramManifestTrackId } from "../utils/telegramManifest";
import {
  applyTelegramManifestDelete,
  deleteTelegramManifest,
  type TelegramManifestDeleteOutcome,
} from "../utils/telegramManifestOps";
import { telegramCommandErrorText } from "../ui/telegramCommandErrorText";

export interface ManifestDeleteTarget {
  peerId: string;
  messageId: number;
  title: string;
  partCount: number;
}

export function useMenuManifestDelete(t: TFunction) {
  const [isDeleting, setIsDeleting] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [target, setTarget] = useState<ManifestDeleteTarget | null>(null);
  const isDeletingRef = useRef(false);

  const openDeleteConfirm = (track: Track) => {
    const parsed = parseTelegramManifestTrackId(track.id);
    if (parsed === null) return;
    setTarget({
      peerId: parsed.peerId,
      messageId: parsed.messageId,
      title: track.originalName?.trim() || track.title,
      partCount: track.telegramManifest?.partCount ?? 0,
    });
    setShowDeleteConfirm(true);
  };

  const handleDelete = async () => {
    if (!target || isDeletingRef.current || isDeleting) return;
    isDeletingRef.current = true;
    setIsDeleting(true);
    try {
      const outcome: TelegramManifestDeleteOutcome =
        await deleteTelegramManifest(target.peerId, target.messageId);
      const accountId = getActiveAccountId();
      const row = await db.telegramManifests.get([
        accountId,
        target.peerId,
        target.messageId,
      ]);
      let removed = false;
      if (row !== undefined) {
        const applied = await applyTelegramManifestDelete(
          accountId,
          row,
          outcome,
        );
        removed = applied.removed;
      } else {
        const remainingRealFailures = outcome.failed.filter(
          (failure) => failure.code !== "missing",
        );
        removed =
          outcome.deletedMessageIds.includes(target.messageId) &&
          remainingRealFailures.length === 0;
      }
      setShowDeleteConfirm(false);
      if (removed) {
        showSuccessToast(
          t("telegram.manifest.delete_success", {
            deleted: outcome.deletedCount,
          }),
        );
      } else {
        showErrorToast(
          t("telegram.manifest.delete_partial", {
            deleted: outcome.deletedCount,
            total: outcome.totalCount,
            failed: outcome.failed.length,
          }),
        );
      }
    } catch (err: unknown) {
      const normalized = normalizeTelegramError(err);
      void captureError({
        level: "error",
        source: "useMenuManifestDelete",
        message: `delete-manifest-failed:${normalized.code}`,
      });
      showErrorToast(
        telegramCommandErrorText(t, normalized) ??
          t("telegram.manifest.delete_failed"),
      );
    } finally {
      isDeletingRef.current = false;
      setIsDeleting(false);
    }
  };

  return {
    isDeleting,
    showDeleteConfirm,
    setShowDeleteConfirm,
    target,
    openDeleteConfirm,
    handleDelete,
  };
}
