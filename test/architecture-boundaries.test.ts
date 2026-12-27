import { glob, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT_DIR = path.resolve(import.meta.dirname, "..");
const SRC_DIR = path.join(ROOT_DIR, "src");

describe("architecture boundaries", () => {
  it("keeps shared, server, and ui dependencies one-way", async () => {
    const imports = await readSourceImports();
    const violations = imports.flatMap((entry) => {
      const fromLayer = layerFor(entry.file);
      return entry.imports
        .map((specifier) => ({
          specifier,
          resolved: resolveLocalImport(entry.file, specifier)
        }))
        .filter((item): item is { specifier: string; resolved: string } => item.resolved !== null)
        .map(({ specifier, resolved }) => ({
          file: entry.file,
          specifier,
          toLayer: layerFor(resolved),
          fromLayer
        }))
        .filter(({ fromLayer, toLayer }) => {
          if (fromLayer === "shared") {
            return toLayer !== "shared";
          }
          if (fromLayer === "server") {
            return toLayer === "ui";
          }
          if (fromLayer === "ui") {
            return toLayer === "server";
          }
          return false;
        });
    });

    expect(formatViolations(violations)).toEqual([]);
  });

  it("keeps the source module graph free of import cycles", async () => {
    const files = await readSourceFiles(SRC_DIR);
    const known = new Set(files);
    const resolve = (from: string, specifier: string): string | null => {
      if (!specifier.startsWith(".")) return null;
      const base = path.resolve(path.dirname(from), specifier).replace(/\.js$/, "");
      for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
        if (known.has(candidate)) return candidate;
      }
      return null;
    };
    const graph = new Map<string, string[]>();
    for (const file of files) {
      const targets = extractImportSpecifiers(await readFile(file, "utf8"))
        .map((specifier) => resolve(file, specifier))
        .filter((target): target is string => target !== null);
      graph.set(file, [...new Set(targets)]);
    }
    const cycles = findCycles(graph).map((component) => component.map(relativePath).join(" -> "));
    expect(cycles).toEqual([]);
  });

  it("keeps persistence and proxy transaction helpers below orchestration modules", async () => {
    const imports = await readSourceImports();
    const known = new Set(imports.map((entry) => relativePath(entry.file)));

    // A rule whose files were renamed or deleted would silently pass forever, so
    // treat a rule that no longer matches reality as a failure in its own right.
    expect(staleRules(known)).toEqual([]);

    const violations = imports.flatMap((entry) => {
      const file = relativePath(entry.file);
      return BOUNDARY_RULES
        .filter((rule) => rule.pattern.test(file) && !rule.exempt?.includes(file))
        .flatMap((rule) =>
          rule.forbidden
            .filter((specifier) => entry.imports.includes(specifier))
            .map((specifier) => `${file} must not import ${specifier} (${rule.reason})`)
        );
    });

    expect(violations).toEqual([]);
  });
});

interface BoundaryRule {
  reason: string;
  // Matched against every current and future source file, so new files in these
  // layers are covered without touching this table.
  pattern: RegExp;
  exempt?: string[];
  forbidden: string[];
}

const BOUNDARY_RULES: BoundaryRule[] = [
  {
    reason: "config persistence belongs in config-file-repository.ts",
    pattern: /^src\/server\/config/,
    exempt: ["src/server/config-file-repository.ts"],
    forbidden: ["node:fs", "node:fs/promises"]
  },
  {
    reason: "transport compression belongs in the upstream stream helpers",
    pattern: /^src\/server\/compaction-bridge\.ts$/,
    forbidden: ["node:zlib"]
  },
  {
    reason: "this module sits below the orchestration layer",
    pattern: /^src\/server\/(?:openai-proxy-transaction|proxy-support)\.ts$/,
    forbidden: ["./openai-proxy.js", "./claude-proxy.js", "./upstream-client.js"]
  },
  {
    reason: "protocol conversion direction modules import shared helpers, not the public barrel",
    pattern: /^src\/server\/protocol-conversion-(?:shared|requests-anthropic|requests-to-anthropic|requests-from-anthropic|requests-chat|responses)\.ts$/,
    forbidden: ["./protocol-conversion.js"]
  },
  {
    reason: "protocol conversion request directions sit below the requests-anthropic facade",
    pattern: /^src\/server\/protocol-conversion-requests-(?:to|from)-anthropic\.ts$/,
    forbidden: ["./protocol-conversion-requests-anthropic.js"]
  },
  {
    reason: "protocol stream direction modules import shared helpers, not the public barrel",
    pattern: /^src\/server\/protocol-stream-(?:shared|anthropic|responses-to-anthropic|chat)\.ts$/,
    forbidden: ["./protocol-stream.js"]
  },
  {
    reason: "protocol shared helpers sit below the direction modules",
    pattern: /^src\/server\/protocol-(?:conversion|stream)-shared\.ts$/,
    forbidden: [
      "./protocol-conversion-requests-anthropic.js",
      "./protocol-conversion-requests-chat.js",
      "./protocol-conversion-responses.js",
      "./protocol-stream-anthropic.js",
      "./protocol-stream-responses-to-anthropic.js",
      "./protocol-stream-chat.js"
    ]
  },
  {
    reason: "decision trace collection stays a leaf module",
    pattern: /^src\/server\/decision-trace\.ts$/,
    forbidden: ["./openai-proxy.js", "./claude-proxy.js", "./logger.js", "./http.js"]
  },
  {
    reason: "OpenAI proxy flow modules import shared helpers, not the entry module",
    pattern: /^src\/server\/openai-proxy-(?:primary|compact)\.ts$/,
    forbidden: ["./openai-proxy.js"]
  },
  {
    reason: "OpenAI proxy shared helpers sit below the flow modules",
    pattern: /^src\/server\/openai-proxy-shared\.ts$/,
    forbidden: ["./openai-proxy.js", "./openai-proxy-primary.js", "./openai-proxy-compact.js"]
  },
  {
    reason: "runtime API domain handlers sit below the dispatcher",
    pattern: /^src\/server\/api-(?:log|model)-routes\.ts$/,
    forbidden: ["./api-runtime-routes.js"]
  },
  {
    reason: "capture state store sits below RequestLogger",
    pattern: /^src\/server\/logger-capture-state\.ts$/,
    forbidden: ["./logger.js"]
  },
  {
    reason: "schema migrations and backfills sit below RequestLogger",
    pattern: /^src\/server\/logger-migrations\.ts$/,
    forbidden: ["./logger.js"]
  },
  {
    reason: "Claude scene routing sits below the claude-models facade",
    pattern: /^src\/server\/claude-scene\.ts$/,
    forbidden: ["./claude-models.js", "./claude-proxy.js"]
  },
  {
    reason: "upstream client modules import shared helpers, not the public barrel",
    pattern: /^src\/server\/upstream-client-(?:shared|buffered|stream)\.ts$/,
    forbidden: ["./upstream-client.js"]
  },
  {
    reason: "upstream client shared helpers sit below the buffered and stream modules",
    pattern: /^src\/server\/upstream-client-shared\.ts$/,
    forbidden: ["./upstream-client-buffered.js", "./upstream-client-stream.js"]
  },
  {
    reason: "upstream client buffered transport sits below the retrying stream wrapper",
    pattern: /^src\/server\/upstream-client-buffered\.ts$/,
    forbidden: ["./upstream-client-stream.js"]
  }
];

function staleRules(known: Set<string>): string[] {
  return BOUNDARY_RULES.flatMap((rule) => {
    const matched = [...known].filter((file) => rule.pattern.test(file));
    const problems = matched.length === 0 ? ["matches no source file"] : [];

    for (const file of rule.exempt ?? []) {
      if (!known.has(file)) {
        problems.push(`exempts ${file}, which no longer exists`);
      }
    }

    for (const specifier of rule.forbidden) {
      const resolved = matched.length === 0
        ? null
        : resolveLocalImport(path.join(ROOT_DIR, matched[0]), specifier);
      if (resolved !== null && !known.has(relativePath(resolved))) {
        problems.push(`forbids ${specifier}, which no longer exists`);
      }
    }

    return problems.map((problem) => `rule ${rule.pattern} ${problem}; update or remove it`);
  });
}

type Layer = "shared" | "server" | "ui" | "other";

interface SourceImport {
  file: string;
  imports: string[];
}

async function readSourceImports(): Promise<SourceImport[]> {
  const files = await readSourceFiles(SRC_DIR);
  return Promise.all(files.map(async (file) => ({
    file,
    imports: extractImportSpecifiers(await readFile(file, "utf8"))
  })));
}

async function readSourceFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for await (const file of glob("**/*.{ts,tsx,js,jsx}", { cwd: directory })) {
    files.push(path.join(directory, file));
  }
  return files.sort();
}

function extractImportSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const importExportPattern = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  const dynamicImportPattern = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const match of source.matchAll(importExportPattern)) {
    specifiers.push(match[1]);
  }
  for (const match of source.matchAll(dynamicImportPattern)) {
    specifiers.push(match[1]);
  }
  return specifiers;
}

function resolveLocalImport(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) {
    return null;
  }

  const resolved = path.resolve(path.dirname(fromFile), specifier);
  return resolved.endsWith(".js")
    ? resolved.slice(0, -".js".length) + ".ts"
    : resolved;
}

function layerFor(file: string): Layer {
  const relative = relativePath(file);
  if (relative.startsWith("src/shared/")) {
    return "shared";
  }
  if (relative.startsWith("src/server/")) {
    return "server";
  }
  if (relative.startsWith("src/ui/")) {
    return "ui";
  }
  return "other";
}

function findCycles(graph: Map<string, string[]>): string[][] {
  let index = 0;
  const indices = new Map<string, number>();
  const lowLinks = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const visit = (node: string): void => {
    indices.set(node, index);
    lowLinks.set(node, index);
    index += 1;
    stack.push(node);
    onStack.add(node);
    for (const next of graph.get(node) ?? []) {
      if (!indices.has(next)) {
        visit(next);
        lowLinks.set(node, Math.min(lowLinks.get(node)!, lowLinks.get(next)!));
      } else if (onStack.has(next)) {
        lowLinks.set(node, Math.min(lowLinks.get(node)!, indices.get(next)!));
      }
    }
    if (lowLinks.get(node) !== indices.get(node)) return;
    const component: string[] = [];
    let member: string;
    do {
      member = stack.pop()!;
      onStack.delete(member);
      component.push(member);
    } while (member !== node);
    if (component.length > 1) cycles.push(component);
  };
  for (const node of graph.keys()) {
    if (!indices.has(node)) visit(node);
  }
  return cycles;
}

function formatViolations(
  violations: Array<{ file: string; specifier: string; fromLayer: Layer; toLayer: Layer }>
): string[] {
  return violations.map((violation) =>
    `${relativePath(violation.file)} imports ${violation.specifier} from ${violation.fromLayer} to ${violation.toLayer}`
  );
}

function relativePath(file: string): string {
  return path.relative(ROOT_DIR, file).split(path.sep).join("/");
}
