import { useState } from "react";
import { useTranslation } from "react-i18next";

import { OptionDropdown } from "../../components/OptionDropdown";
import {
  UPLOAD_CHUNK_OPTIONS,
  getUploadChunkMib,
  setUploadChunkMib,
} from "../../../utils/uploadSettings";

/**
 * Chunk-size picker: the shipped `OptionDropdown` in its default styling, the
 * same way `ThemeDropdown` wraps it — no custom trigger, no custom menu, no
 * custom colours. A native `<select>` was the first attempt and it was the odd
 * one out: every other Settings choice is this dropdown, so the page had two
 * different dropdown looks for the same kind of decision.
 *
 * Local state exists only to re-render the trigger after a pick: the value's
 * source of truth is localStorage (`uploadSettings`), which nothing else
 * subscribes to — the queue re-reads it on its next dispatch.
 */
export function UploadChunkDropdown() {
  const { t } = useTranslation();
  const [chunkMib, setChunkMibState] = useState(getUploadChunkMib);

  const options = UPLOAD_CHUNK_OPTIONS.map((mib) => ({
    value: String(mib),
    label: `${String(mib)} MiB`,
  }));

  return (
    <OptionDropdown
      ariaLabel={t("settings.upload_chunk_size")}
      value={String(chunkMib)}
      options={options}
      onChange={(value) => {
        const next = Number(value);
        setChunkMibState(next);
        setUploadChunkMib(next);
      }}
    />
  );
}
