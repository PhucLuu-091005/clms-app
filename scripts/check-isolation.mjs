import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// FT-4: design diversity needs independent code, so these folders share nothing.
const GUARDED = ["checkers/a", "checkers/b", "checkers/c", "watchdog"];
const SKIP_DIRS = new Set(["node_modules", "dist", "__pycache__", ".venv", "coverage"]);
const JS_EXT = /\.(?:[cm]?[jt]sx?)$/;
const PY_FORBIDDEN_ROOTS = [
  "clms", "server", "worker", "shared", "checkers", "watchdog",
  "checker_a", "checker_b", "checker_c",
];

const JS_PATTERNS = [
  /\bfrom\s*["'`]([^"'`]+)["'`]/g,
  /\bimport\s*["'`]([^"'`]+)["'`]/g,
  /\b(?:require(?:\.resolve)?|import)\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
];

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else yield full;
  }
}

function ownPackageName(dir) {
  const manifest = join(dir, "package.json");
  if (!existsSync(manifest)) return null;
  return JSON.parse(readFileSync(manifest, "utf8")).name ?? null;
}

function ownPythonModules(dir) {
  const names = new Set();
  for (const file of walk(dir)) {
    if (file.endsWith(".py")) names.add(relative(dir, file).split(sep)[0].replace(/\.py$/, ""));
  }
  return names;
}

function jsImports(source) {
  return JS_PATTERNS.flatMap((re) => [...source.matchAll(re)].map((m) => m[1]));
}

function pythonImports(source) {
  const found = [];
  for (const line of source.split("\n")) {
    // Matches after `;` and `:` so `import a; import b` and `try: import c` are seen.
    for (const stmt of line.matchAll(/(?:^|[;:])\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.,\s]+))/g)) {
      const specs = stmt[1] ? [stmt[1]] : stmt[2].split(",").map((n) => n.trim().split(/\s+/)[0]);
      for (const spec of specs) if (spec) found.push({ spec, root: spec.split(".")[0] });
    }
    for (const m of line.matchAll(/\b(?:import_module|__import__)\s*\(\s*["']([\w.]+)["']/g)) {
      found.push({ spec: m[1], root: m[1].split(".")[0] });
    }
    // Discover with -t already sets the path, so any change is an escape hatch.
    if (/\bsys\.path\b|\bPYTHONPATH\b/.test(line)) found.push({ spec: "sys.path", escape: true });
  }
  return found;
}

export function checkIsolation(root) {
  const violations = [];
  const modulesOf = new Map();
  for (const guard of GUARDED) {
    const dir = join(root, guard);
    if (existsSync(dir)) modulesOf.set(guard, ownPythonModules(dir));
  }
  for (const guard of GUARDED) {
    const dir = join(root, guard);
    if (!existsSync(dir)) continue;
    const ownName = ownPackageName(dir);
    const ownModules = modulesOf.get(guard);
    const forbidden = new Set(PY_FORBIDDEN_ROOTS);
    for (const [other, mods] of modulesOf) if (other !== guard) mods.forEach((m) => forbidden.add(m));
    for (const file of walk(dir)) {
      const source = readFileSync(file, "utf8");
      const report = (importPath, reason) =>
        violations.push({ file: relative(root, file).split(sep).join("/"), importPath, reason });

      if (JS_EXT.test(file)) {
        for (const spec of jsImports(source)) {
          if (spec.startsWith("@clms/") && spec !== ownName) report(spec, "imports another @clms package");
          else if (spec.startsWith("/")) report(spec, "absolute path leaves its own folder");
          else if (spec.startsWith(".")) {
            const target = resolve(dirname(file), spec);
            if (target !== dir && !target.startsWith(dir + sep)) report(spec, "relative path leaves its own folder");
          }
        }
      } else if (file.endsWith(".py")) {
        for (const imp of pythonImports(source)) {
          if (imp.escape) report(imp.spec, "changes the Python import path");
          else if (forbidden.has(imp.root) && !ownModules.has(imp.root)) {
            report(imp.spec, "imports another isolated component");
          }
        }
      }
    }
  }
  return violations;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const violations = checkIsolation(root);
  for (const v of violations) console.error(`isolation violation: ${v.file} imports "${v.importPath}" (${v.reason})`);
  if (violations.length > 0) process.exit(1);
  console.log("isolation check passed");
}
