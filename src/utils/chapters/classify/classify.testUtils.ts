import type { ChapterInput, ChapterKind } from "../types";
import { classifyChapter } from "./index";

/**
 * The duration of the file the user actually reported. Every position-sensitive
 * case below uses it, so the ratios in the assertions are the ones the real file
 * produces instead of made-up ones.
 */
export const TRACK_DURATION = 1418.048;

/**
 * Title-only classification: `end === start` and `duration === 0` mean "no
 * timing context", which is exactly the state a folder scan is in before any
 * player has opened the file.
 */
export function classifyTitle(title: string): ReturnType<typeof classifyChapter> {
  return classifyChapter({ title, start: 0, end: 0, duration: 0 });
}

export function classifyAt(
  title: string,
  start: number,
  end: number,
  duration = TRACK_DURATION,
): ReturnType<typeof classifyChapter> {
  return classifyChapter({ title, start, end, duration });
}

export function kindOf(title: string): ChapterKind | null {
  return classifyTitle(title).kind;
}

/**
 * Verbatim from `mpv chapter-list` of
 * `[A&C] One Piece - 0125 [DVDrip] [Multi-Audio-Subs] [v2] [3D77B06F].mkv`.
 * Spanish chapter titles: `Parte`, `por`, `Adelanto`.
 */
export const REAL_FILE_CHAPTERS: readonly ChapterInput[] = [
  { title: "Intro", start: 0, end: 26.151, duration: TRACK_DURATION },
  {
    title: 'Opening 03 - "Hikari E" por The Babystars',
    start: 26.151,
    end: 110.544,
    duration: TRACK_DURATION,
  },
  { title: "Parte A", start: 110.544, end: 710.543, duration: TRACK_DURATION },
  { title: "Parte B", start: 710.543, end: 1314.547, duration: TRACK_DURATION },
  {
    title: 'Ending 08 - "Shining ray" por Janne Da Arc',
    start: 1314.547,
    end: 1385.551,
    duration: TRACK_DURATION,
  },
  {
    title: "Adelanto",
    start: 1385.551,
    end: 1418.016,
    duration: TRACK_DURATION,
  },
];

/**
 * Every entry here is content, not a skippable segment. The list mixes the
 * languages whose releases the user actually has, plus the generic numbering
 * patterns every encoder invents.
 */
export const MAIN_CONTENT_TITLES: readonly string[] = [
  "Parte A",
  "Parte B",
  "Part A",
  "Part B",
  "Part C",
  "Part 1",
  "Part 2",
  "Chapter 1",
  "Chapter 01",
  "Scene 1",
  "Scene 01",
  "Section 1",
  "Episode 5",
  "章节 1",
  "章節 1",
  "챕터 1",
  "Capítulo 1",
  "Capítulo 01",
  "Cap 1",
  "(1)",
  "1",
  "01",
  "本編",
  "前編",
  "後編",
  "アバン",
  "アバンタイトル",
  "avant title",
  "avant",
  "cold open",
  "prologue",
  "main story",
  "main part",
  "epilogue",
  "after credits",
  "after-credits",
  "post credits",
  "mid credits",
  "stinger",
  "special",
  "ova",
  "彩蛋",
  "小剧场",
  "正片",
  "番外",
  "序幕剧情",
  "본편",
  "에필로그",
  "phần chính",
  "nội dung chính",
  "основная часть",
  "эпилог",
  "parte principal",
  "partie principale",
  "bölüm a",
];

export const TRAP_TITLES: readonly string[] = [
  "Stop",
  "Hope",
  "Red",
  "Episode",
  "Adventure",
  "Ending the War",
  "The Ending Begins",
  "Opening Night",
  "Credits Roll",
  "Endless Nights",
  "Redacted",
  "The CM Song",
  "Added Value",
  "The Preface",
  "Edgar",
];

export const MULTILINGUAL_SAMPLES: readonly {
  readonly kind: ChapterKind;
  readonly titles: readonly string[];
}[] = [
  {
    kind: "intro",
    titles: [
      "Opening",
      "オープニング",
      "片头曲",
      "заставка",
      "mở đầu",
      "açılış",
    ],
  },
  {
    kind: "outro",
    titles: [
      "Ending",
      "エンディング",
      "片尾曲",
      "эндинг",
      "kết thúc",
      "créditos finales",
    ],
  },
  {
    kind: "recap",
    titles: [
      "Previously on",
      "前回のあらすじ",
      "前情提要",
      "지난 이야기",
      "resumen",
      "ранее",
    ],
  },
  {
    kind: "preview",
    titles: [
      "Next episode preview",
      "次回予告",
      "下集预告",
      "adelanto",
      "анонс",
      "xem trước",
    ],
  },
  {
    kind: "sponsor",
    titles: [
      "Commercial break",
      "提供",
      "赞助商",
      "협찬사",
      "pausa comercial",
      "реклама",
    ],
  },
];
