import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

declare const process: { env: { TAURI_DEV_HOST?: string } };

const host = process.env.TAURI_DEV_HOST;

const projectRoot = fileURLToPath(new URL(".", import.meta.url))
  .replace(/\\/g, "/")
  .replace(/\/+$/, "");

// Static-import closures for the largest app features. Each closure is
// self-contained (it includes every static dependency not already claimed by
// an earlier chunk), so the resulting chunks form an acyclic graph and stay
// under Vite's 500 kB warning threshold without changing loading semantics.
const APP_CHUNK_ROOTS: Array<[string, string]> = [
  ["app-now-playing", "src/ui/NowPlayingOverlay.tsx"],
  ["app-player-bar", "src/ui/PlayerBar/PlayerBar.tsx"],
  ["app-upload", "src/ui/components/UploadDropZone.tsx"],
  ["app-shell", "src/ui/layouts/AppShell.tsx"],
  ["app-pip", "src/ui/PipWindowView.tsx"],
];

function buildAppChunkMap(): Map<string, string> {
  const srcRoot = path.join(projectRoot, "src");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "locales") walk(full);
      } else if (
        /\.(ts|tsx)$/.test(entry.name) &&
        !entry.name.endsWith(".test.ts") &&
        !entry.name.endsWith(".test.tsx") &&
        !entry.name.endsWith(".d.ts")
      ) {
        files.push(path.relative(projectRoot, full).replace(/\\/g, "/"));
      }
    }
  };
  walk(srcRoot);
  const fileSet = new Set(files);
  const importRe =
    /(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  const graph = new Map<string, string[]>();
  for (const file of files) {
    const source = fs.readFileSync(path.join(projectRoot, file), "utf8");
    const deps = new Set<string>();
    let match: RegExpExecArray | null;
    while ((match = importRe.exec(source)) !== null) {
      const spec = match[1];
      if (!spec || !spec.startsWith(".")) continue;
      const base = path.posix.normalize(
        path.posix.join(path.posix.dirname(file), spec),
      );
      for (const candidate of [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        `${base}/index.ts`,
        `${base}/index.tsx`,
      ]) {
        if (fileSet.has(candidate)) {
          deps.add(candidate);
          break;
        }
      }
    }
    graph.set(file, Array.from(deps));
  }
  const assigned = new Set<string>();
  const chunkMap = new Map<string, string>();
  for (const [chunk, root] of APP_CHUNK_ROOTS) {
    if (!fileSet.has(root) || assigned.has(root)) continue;
    const closure = new Set<string>();
    const stack = [root];
    while (stack.length > 0) {
      const current = stack.pop();
      if (!current || closure.has(current) || assigned.has(current)) continue;
      closure.add(current);
      for (const dep of graph.get(current) ?? []) {
        if (!assigned.has(dep) && !closure.has(dep)) stack.push(dep);
      }
    }
    closure.forEach((file) => {
      assigned.add(file);
      chunkMap.set(file, chunk);
    });
  }
  return chunkMap;
}

const appChunkMap = buildAppChunkMap();

// https://vite.dev/config/
export default defineConfig(({ command }) => ({
  // React Compiler: automatic memoization (react.dev/learn/react-compiler).
  // @vitejs/plugin-react < 6.0.0 accepts the inline babel config; the compiler
  // plugin runs first in the babel pipeline per the official install guide.
  plugins: [
    react({
      babel: {
        plugins: ["babel-plugin-react-compiler"],
      },
    }),
  ],

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },

  // Ở production chỉ drop 'debugger'. KHÔNG drop 'console'.
  // WHY: logger.ts monkeypatch console ở RUNTIME (initLogger tại main.tsx) —
  //   - console.log/info/debug -> no-op (im lặng ở prod)
  //   - console.warn/error     -> redact secret qua sanitizeArg (ẩn link/id/token)
  // esbuild.drop:['console'] xoá MỌI lời gọi console.* ở build-time (Vite/esbuild),
  // nên monkeypatch không bao giờ chạy -> mất TOÀN BỘ observability lỗi production
  // và biến nhánh PROD của logger.ts thành dead code. Bảo mật vẫn đảm bảo vì logger
  // đã redact. Nguồn: REFACTOR_MASTER_PLAN.md "Chuẩn tham chiếu 2026" (L33) +
  // vitejs/vite docs (config/shared-options.md `esbuild.drop`; guide/migration.md).
  // Vite 8 (rolldown/oxc) đổi sang build.rolldownOptions...drop* nhưng hành vi drop giữ nguyên.
  // => KHÔNG tự thêm lại 'console' vào drop; muốn tắt log prod hãy sửa logger.ts.
  esbuild: {
    drop: command === "build" ? ["debugger"] : undefined,
  },
  build: {
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, "/");
          if (normalized.includes("node_modules")) {
            if (
              /\/(react|react-dom|react-i18next|i18next|scheduler|dexie|dexie-react-hooks|lucide-react|@tanstack|zustand|use-sync-external-store)\//.test(
                normalized,
              ) ||
              normalized.includes("node_modules/@tauri-apps/")
            ) {
              return "vendor";
            }
            if (
              /\/(music-metadata|file-type|strtok3|token-types|@tokenizer|@borewit|content-type|media-typer|debug|ms|uint8array-extras|peek-readable|ieee754|win-guid)\//.test(
                normalized,
              )
            ) {
              return "vendor-meta";
            }
            return "vendor-misc";
          }
          if (!normalized.startsWith(`${projectRoot}/`)) return undefined;
          return appChunkMap.get(normalized.slice(projectRoot.length + 1));
        },
      },
    },
  },
}));
