import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "vitest";

it("spec.type-ownership compiles public package imports and rejects private evidence types", () => {
  const arc = fileURLToPath(new URL("../", import.meta.url));
  const tsc = fileURLToPath(import.meta.resolve("typescript/bin/tsc"));
  const consumer = mkdtempSync(join(tmpdir(), "arc-type-consumer-"));
  try {
    const installed = join(consumer, "node_modules", "arc");
    mkdirSync(installed, { recursive: true });
    copyFileSync(join(arc, "package.json"), join(installed, "package.json"));
    execFileSync(
      process.execPath,
      [
        tsc,
        "-p",
        "tsconfig.build.json",
        "--emitDeclarationOnly",
        "--outDir",
        join(installed, "dist"),
      ],
      { cwd: arc, stdio: "inherit" },
    );
    const privateTypeChecks = ["types", "parser", "runtime", "host-utils"]
      .flatMap((subpath, index) =>
        ["ProducerEvidence", "CoherenceJudgment", "SourceFact"].map(
          (name) =>
            `// @ts-expect-error Internal types are private to Arc.\nimport type { ${name} as ${name}${index} } from "arc/${subpath}";`,
        ),
      )
      .join("\n");
    copyFileSync(
      join(arc, "__tests__", "fixtures", "public-package.mts"),
      join(consumer, "consumer.mts"),
    );
    writeFileSync(
      join(consumer, "private-imports.mts"),
      [
        privateTypeChecks,
        "// @ts-expect-error Internal modules have no public package subpath.",
        'import type { ProducerEvidence } from "arc/spec/resolution";',
      ].join("\n"),
    );
    execFileSync(
      process.execPath,
      [
        tsc,
        "--ignoreConfig",
        "--strict",
        "--noEmit",
        "--target",
        "es2022",
        "--module",
        "nodenext",
        "consumer.mts",
        "private-imports.mts",
      ],
      { cwd: consumer, stdio: "inherit" },
    );
  } finally {
    rmSync(consumer, { recursive: true, force: true });
  }
}, 30_000);
