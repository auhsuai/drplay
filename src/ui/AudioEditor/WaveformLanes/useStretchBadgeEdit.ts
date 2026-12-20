import { useEffect, useRef, useState } from "react";
import type { Clip, Edl } from "../../../audioEditor/edl";
import {
  clipSpeedPercent,
  formatSpeedPercentValue,
  setClipSpeedPercent,
  type EditTransform,
} from "../../../audioEditor/editing";
import type { StretchBadgeBounds } from "../waveformDrawing";

export interface StretchBadgeEdit {
  clipId: string;
  value: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

export function useStretchBadgeEdit({
  edl,
  onApplyEdit,
}: {
  edl: Edl;
  onApplyEdit: (label: string, transform: EditTransform) => void;
}) {
  const [badgeEdit, setBadgeEdit] = useState<StretchBadgeEdit | null>(null);
  const badgeInputRef = useRef<HTMLInputElement | null>(null);
  const badgeCancelRef = useRef(false);
  const badgeOpenRef = useRef(false);
  const badgeEditClipId = badgeEdit?.clipId ?? null;

  useEffect(() => {
    if (badgeEditClipId !== null) {
      badgeInputRef.current?.focus();
      badgeInputRef.current?.select();
    }
  }, [badgeEditClipId]);

  const openBadgeEdit = (clip: Clip, bounds: StretchBadgeBounds): void => {
    badgeCancelRef.current = false;
    badgeOpenRef.current = true;
    setBadgeEdit({
      clipId: clip.id,
      value: formatSpeedPercentValue(clipSpeedPercent(clip)),
      left: bounds.left,
      top: bounds.top,
      width: bounds.width,
      height: bounds.height,
    });
  };

  const commitBadgeEdit = () => {
    if (!badgeOpenRef.current) return;
    const edit = badgeEdit;
    if (!edit) return;
    badgeOpenRef.current = false;
    setBadgeEdit(null);
    const raw = edit.value.trim().replace(",", ".");
    if (!raw) return;
    const percent = Number(raw);
    if (!Number.isFinite(percent) || percent <= 0) return;
    const clip = edl.clips.find((c) => c.id === edit.clipId);
    if (!clip) return;
    if (Math.abs(clipSpeedPercent(clip) - percent) < 0.0005) return;
    const clipId = edit.clipId;
    onApplyEdit("Stretch clip", (state) =>
      setClipSpeedPercent(state, clipId, percent),
    );
  };

  const updateBadgeValue = (value: string) => {
    if (!badgeEdit) return;
    setBadgeEdit({ ...badgeEdit, value });
  };

  const cancelBadgeEdit = () => {
    badgeCancelRef.current = true;
    badgeOpenRef.current = false;
    setBadgeEdit(null);
  };

  const handleBadgeBlur = () => {
    if (badgeCancelRef.current) {
      badgeCancelRef.current = false;
      return;
    }
    commitBadgeEdit();
  };

  return {
    badgeEdit,
    badgeInputRef,
    openBadgeEdit,
    updateBadgeValue,
    commitBadgeEdit,
    cancelBadgeEdit,
    handleBadgeBlur,
  };
}
