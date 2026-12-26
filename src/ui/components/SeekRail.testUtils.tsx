import { render, screen } from "@testing-library/react";
import { useRef } from "react";
import { SeekRail } from "./SeekRail";
import type { SeekRailProps } from "./SeekRail";
import { useSeekHover } from "./useSeekHover";
import type { ActiveSkipSegment } from "../../utils/skipSegments/types";
import type { ClassifiedChapter } from "../../utils/chapters/types";

export const DURATION = 100;

export function makeSegment(
  overrides: Partial<ActiveSkipSegment> = {},
): ActiveSkipSegment {
  return {
    id: "segment-1",
    scope: { kind: "file", trackId: "track-1" },
    start: 10,
    end: 20,
    category: "intro",
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
    source: "file",
    ...overrides,
  };
}

/** One classified chapter; `kind: null` means main content (never painted). */
export function makeChapter(
  overrides: Partial<ClassifiedChapter> = {},
): ClassifiedChapter {
  return {
    title: "Chapter",
    start: 0,
    end: 10,
    duration: DURATION,
    kind: "intro",
    score: 8,
    reason: "exact:en:intro",
    ...overrides,
  };
}

/**
 * SeekRail takes six refs and four pointer handlers because it is a pure
 * presentational shell: the owning bar owns the drag/hover machines. The harness
 * supplies throwaway ones so the tests only exercise the segment layer.
 */
export function renderRail(overrides: Partial<SeekRailProps> = {}) {
  const noop = () => undefined;
  function Harness() {
    const progressBarRef = useRef<HTMLDivElement>(null);
    const bufferFillRef = useRef<HTMLDivElement>(null);
    const progressFillRef = useRef<HTMLDivElement>(null);
    const thumbRef = useRef<HTMLDivElement>(null);
    const tooltipRef = useRef<HTMLDivElement>(null);
    const bufferPreviewRef = useRef<HTMLDivElement>(null);
    return (
      <SeekRail
        progressBarRef={progressBarRef}
        bufferFillRef={bufferFillRef}
        progressFillRef={progressFillRef}
        thumbRef={thumbRef}
        tooltipRef={tooltipRef}
        bufferPreviewRef={bufferPreviewRef}
        isHovering={false}
        isDragging={false}
        duration={DURATION}
        onPointerDown={noop}
        onPointerEnter={noop}
        onPointerMove={noop}
        onPointerLeave={noop}
        {...overrides}
      />
    );
  }
  return render(<Harness />);
}

/**
 * Render the rail with the REAL hover machine attached.
 *
 * The plain `renderRail` harness stubs the pointer handlers (the rail is a
 * presentational shell), so nothing ever writes the tooltip's text or position.
 * The clipping fix is precisely about where that write lands, so these tests
 * need `useSeekHover` — the hook that owns the per-pointermove writes — wired to
 * the same refs the rail renders into.
 */
export function renderHoverableRail(
  overrides: Partial<SeekRailProps> = {},
): ReturnType<typeof render> {
  function Harness() {
    const progressBarRef = useRef<HTMLDivElement>(null);
    const bufferFillRef = useRef<HTMLDivElement>(null);
    const progressFillRef = useRef<HTMLDivElement>(null);
    const thumbRef = useRef<HTMLDivElement>(null);
    const tooltipRef = useRef<HTMLDivElement>(null);
    const bufferPreviewRef = useRef<HTMLDivElement>(null);
    const ownPlayheadRef = useRef(0);
    const playheadRef = overrides.playheadRef ?? ownPlayheadRef;
    const duration = overrides.duration ?? DURATION;
    const hover = useSeekHover({
      progressBarRef,
      tooltipRef,
      bufferPreviewRef,
      playheadRef,
      duration,
      // The hook owns the tooltip's TEXT, and the rail only supplies the node —
      // so a chapter title reaches the tooltip through here, not through a prop.
      chapters: overrides.chapters,
    });
    return (
      <SeekRail
        progressBarRef={progressBarRef}
        bufferFillRef={bufferFillRef}
        progressFillRef={progressFillRef}
        thumbRef={thumbRef}
        tooltipRef={tooltipRef}
        bufferPreviewRef={bufferPreviewRef}
        isHovering={hover.isHovering}
        isDragging={false}
        duration={duration}
        playheadRef={playheadRef}
        onPointerDown={() => undefined}
        onPointerEnter={hover.handlePointerEnter}
        onPointerMove={hover.handlePointerMove}
        onPointerLeave={hover.handlePointerLeave}
        {...overrides}
      />
    );
  }
  return render(<Harness />);
}

/**
 * The rail with REAL refs and NO hover machine.
 *
 * `renderRail` uses throwaway refs inside a closure, which is fine for painting
 * but useless when a test has to rerender the same rail with different props and
 * read what the placement hook wrote: the prompt's anchor lives on the DOM node
 * the ref points at, and a fresh closure per render would never re-place it.
 * `isHovering` is a plain prop here for the same reason — the test drives it, not
 * the pointer.
 */
export function SeekRailHarness({
  isHovering,
  activePrompt,
  onSkipPrompt,
}: {
  isHovering: boolean;
  activePrompt: ActiveSkipSegment | null;
  onSkipPrompt: () => void;
}): React.JSX.Element {
  const progressBarRef = useRef<HTMLDivElement>(null);
  const bufferFillRef = useRef<HTMLDivElement>(null);
  const progressFillRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const bufferPreviewRef = useRef<HTMLDivElement>(null);
  return (
    <SeekRail
      progressBarRef={progressBarRef}
      bufferFillRef={bufferFillRef}
      progressFillRef={progressFillRef}
      thumbRef={thumbRef}
      tooltipRef={tooltipRef}
      bufferPreviewRef={bufferPreviewRef}
      isHovering={isHovering}
      isDragging={false}
      duration={DURATION}
      onPointerDown={() => undefined}
      onPointerEnter={() => undefined}
      onPointerMove={() => undefined}
      onPointerLeave={() => undefined}
      activePrompt={activePrompt}
      onSkipPrompt={onSkipPrompt}
    />
  );
}

export function markers(): HTMLElement[] {
  return screen.queryAllByTestId("skip-marker");
}
export function chapterMarkers(): HTMLElement[] {
  return screen.queryAllByTestId("chapter-marker");
}

export function fillClipper(): HTMLElement {
  return screen.getByTestId("progress-fill").parentElement as HTMLElement;
}

/** The hoverable harness with a chapters prop the caller can swap mid-test. */
export function HarnessWithChapters({
  chapters,
}: {
  chapters: readonly ClassifiedChapter[] | undefined;
}): React.JSX.Element {
  const progressBarRef = useRef<HTMLDivElement>(null);
  const bufferFillRef = useRef<HTMLDivElement>(null);
  const progressFillRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const bufferPreviewRef = useRef<HTMLDivElement>(null);
  const playheadRef = useRef(0);
  const hover = useSeekHover({
    progressBarRef,
    tooltipRef,
    bufferPreviewRef,
    playheadRef,
    duration: DURATION,
    chapters,
  });
  return (
    <SeekRail
      progressBarRef={progressBarRef}
      bufferFillRef={bufferFillRef}
      progressFillRef={progressFillRef}
      thumbRef={thumbRef}
      tooltipRef={tooltipRef}
      bufferPreviewRef={bufferPreviewRef}
      isHovering={hover.isHovering}
      isDragging={false}
      duration={DURATION}
      onPointerDown={() => undefined}
      onPointerEnter={hover.handlePointerEnter}
      onPointerMove={hover.handlePointerMove}
      onPointerLeave={hover.handlePointerLeave}
    />
  );
}
