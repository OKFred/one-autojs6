import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const mobileRoot = path.join(repositoryRoot, "mobile");
const rtcSidecarRoot = path.join(mobileRoot, "rtc-sidecar");
const outputDirectory = path.resolve(
  process.env.AUTOJS6_RELEASE_OUTPUT ||
    path.join(repositoryRoot, ".tmp", "releases"),
);
const packageJson = JSON.parse(
  fs.readFileSync(path.join(mobileRoot, "package.json"), "utf8"),
);
const releaseVersion = process.env.GITHUB_REF_NAME || process.argv[2] || "";

if (
  !/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/.test(
    releaseVersion,
  )
) {
  throw new Error("Release version must be supplied as a vX.Y.Z tag");
}
if (`v${packageJson.version}` !== releaseVersion) {
  throw new Error(
    `Git tag ${releaseVersion} does not match mobile/package.json v${packageJson.version}`,
  );
}

/** 计算单个文件的 SHA-256。 */
function sha256(filePath) {
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(filePath))
    .digest("hex");
}

/** 跨平台运行 pnpm；Windows 的 .cmd shim 需要通过 cmd.exe。 */
function runPnpm(args, options) {
  if (process.platform === "win32") {
    execFileSync(
      process.env.ComSpec || "cmd.exe",
      ["/d", "/s", "/c", "pnpm", ...args],
      options,
    );
    return;
  }
  execFileSync("pnpm", args, options);
}

/** 运行工作区已安装的跨平台命令，避免触发包管理器依赖重写。 */
function runWorkspaceBinary(packageRoot, command, args) {
  const executable = path.join(
    packageRoot,
    "node_modules",
    ".bin",
    process.platform === "win32" ? `${command}.CMD` : command,
  );
  const options = {
    cwd: packageRoot,
    stdio: "inherit",
  };
  if (process.platform === "win32") {
    execFileSync(
      process.env.ComSpec || "cmd.exe",
      ["/d", "/s", "/c", executable, ...args],
      options,
    );
    return;
  }
  execFileSync(executable, args, options);
}

/** 递归收集普通文件。 */
function listFiles(directory, prefix = "") {
  const result = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const relativePath = path.posix.join(prefix, entry.name);
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory())
      result.push(...listFiles(absolutePath, relativePath));
    else if (entry.isFile()) result.push(relativePath);
  }
  return result.sort();
}

/** 收集 Windows bsdtar 需要显式加入的普通文件和依赖链接。 */
function listArchiveEntries(directory, prefix = "") {
  const result = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const relativePath = path.posix.join(prefix, entry.name);
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      result.push(...listArchiveEntries(absolutePath, relativePath));
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      result.push(relativePath);
    }
  }
  return result.sort();
}

/**
 * 拒绝含链接的最终归档，保证旧版安全校验器可以安装。
 *
 * @param {string} archivePath 待验证的归档路径。
 * @returns {void}
 */
function assertArchiveHasNoLinks(archivePath) {
  const verbose = execFileSync("tar", ["-tvzf", archivePath], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const linkedEntry = verbose
    .split(/\r?\n/)
    .find((line) => line.startsWith("l") || line.startsWith("h"));
  if (linkedEntry) {
    throw new Error("Release archive must not contain symbolic or hard links");
  }
}

/**
 * 从 pnpm-lock.yaml 文本中移除 mobile importer 下的本地 link: 条目，供隔离 staging deploy 解析第三方依赖。
 *
 * @param {string} lockfileContent 原始 pnpm-lock.yaml 文本。
 * @returns {string} 剥离本地 link: 依赖后的 lockfile 文本。
 */
function stripMobileLinkImportersFromLockfile(lockfileContent) {
  const lines = lockfileContent.split(/\r?\n/);
  const output = [];
  let inMobileImporter = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^  mobile:\s*$/.test(line)) {
      inMobileImporter = true;
      output.push(line);
      continue;
    }
    if (inMobileImporter && /^  [a-zA-Z0-9_-]+:\s*$/.test(line)) {
      inMobileImporter = false;
    }
    if (
      inMobileImporter &&
      /^      (?:'[^']+'|[A-Za-z0-9@/_.-]+):\s*$/.test(line) &&
      i + 2 < lines.length &&
      lines[i + 1].includes("specifier: link:") &&
      lines[i + 2].includes("version: link:")
    ) {
      i += 2;
      continue;
    }
    output.push(line);
  }
  return `${output.join("\n").replace(/\n+$/, "")}\n`;
}

/**
 * 递归将本地 `link:` 包及其 `workspace:*` 内部运行时依赖物化复制到发布目录 `node_modules`。
 *
 * @param {string} baseDir 解析 `link:` 相对路径的基准目录。
 * @param {Record<string, string>} dependencies 待处理的依赖映射。
 * @param {string} targetNodeModules 发布包 `node_modules` 根目录。
 * @returns {Record<string, string>} 将 `link:` 替换为真实语义版本后的依赖表。
 */
function materializeLinkedDependencies(
  baseDir,
  dependencies,
  targetNodeModules,
) {
  const visited = new Map();

  /**
   * 复制单个本地包（仅包含运行时 dist 与净化后的 package.json）。
   *
   * @param {string} pkgRealDir 本地包真实目录。
   * @returns {{ name: string, version: string }} 包名与版本号。
   */
  function bundleLocalPackage(pkgRealDir) {
    const resolvedDir = fs.realpathSync(pkgRealDir);
    if (visited.has(resolvedDir)) {
      return visited.get(resolvedDir);
    }
    const rawPkg = JSON.parse(
      fs.readFileSync(path.join(resolvedDir, "package.json"), "utf8"),
    );
    const info = { name: rawPkg.name, version: rawPkg.version || "0.0.0" };
    visited.set(resolvedDir, info);

    const normalizedDeps = {};
    for (const [depName, depSpec] of Object.entries(
      rawPkg.dependencies || {},
    )) {
      if (
        typeof depSpec === "string" &&
        (depSpec.startsWith("workspace:") || depSpec.startsWith("link:"))
      ) {
        const candidatePath = depSpec.startsWith("link:")
          ? path.resolve(resolvedDir, depSpec.slice("link:".length))
          : path.join(resolvedDir, "node_modules", ...depName.split("/"));
        const childInfo = bundleLocalPackage(candidatePath);
        normalizedDeps[depName] = childInfo.version;
      } else {
        normalizedDeps[depName] = depSpec;
      }
    }

    const destDir = path.join(targetNodeModules, ...info.name.split("/"));
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.mkdirSync(destDir, { recursive: true });

    const distDir = path.join(resolvedDir, "dist");
    if (!fs.existsSync(distDir) || !fs.statSync(distDir).isDirectory()) {
      throw new Error(
        `Linked package ${info.name} is missing built dist/ directory at ${distDir}`,
      );
    }
    fs.cpSync(distDir, path.join(destDir, "dist"), {
      recursive: true,
      dereference: true,
    });
    for (const mapFile of listFiles(path.join(destDir, "dist")).filter(
      (file) => file.endsWith(".d.ts") || file.endsWith(".map"),
    )) {
      fs.rmSync(path.join(destDir, "dist", mapFile), { force: true });
    }

    const cleanPkgJson = {
      name: info.name,
      version: info.version,
      ...(rawPkg.type ? { type: rawPkg.type } : {}),
      ...(rawPkg.main ? { main: rawPkg.main } : {}),
      ...(rawPkg.exports ? { exports: rawPkg.exports } : {}),
      ...(Object.keys(normalizedDeps).length > 0
        ? { dependencies: normalizedDeps }
        : {}),
    };
    fs.writeFileSync(
      path.join(destDir, "package.json"),
      `${JSON.stringify(cleanPkgJson, null, 2)}\n`,
    );
    return info;
  }

  const resolvedTopDependencies = {};
  for (const [depName, depSpec] of Object.entries(dependencies || {})) {
    if (typeof depSpec === "string" && depSpec.startsWith("link:")) {
      const linkedTarget = path.resolve(
        baseDir,
        depSpec.slice("link:".length),
      );
      const bundled = bundleLocalPackage(linkedTarget);
      resolvedTopDependencies[depName] = bundled.version;
    } else {
      resolvedTopDependencies[depName] = depSpec;
    }
  }
  return resolvedTopDependencies;
}

runWorkspaceBinary(mobileRoot, "tsc", []);

const temporaryRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), "one-autojs6-release-"),
);
const releaseRoot = path.join(temporaryRoot, "root");
fs.mkdirSync(releaseRoot, { recursive: true });
try {
  const builtSidecarPath = path.join(
    temporaryRoot,
    "rtc-datachannel-android-arm64",
  );
  const videoPublisher = path.join(temporaryRoot, "task-video-android-arm64");
  const mediaBridge = path.join(mobileRoot, "iphone-media");
  execFileSync(process.execPath, ["build.mjs"], { cwd: mediaBridge, stdio: "inherit" });
  execFileSync("go", [
    "build", "-mod=readonly", "-buildvcs=false", "-trimpath",
    "-ldflags=-checklinkname=0 -s -w", "-o", videoPublisher, "./cmd/iphone-publish",
  ], {
    cwd: rtcSidecarRoot,
    env: { ...process.env, GOOS: "android", GOARCH: "arm64", CGO_ENABLED: "0" },
    stdio: "inherit",
  });
  execFileSync("go", ["test", "./..."], {
    cwd: rtcSidecarRoot,
    stdio: "inherit",
  });
  execFileSync(
    "go",
    [
      "build",
      "-buildvcs=false",
      "-trimpath",
      "-ldflags=-checklinkname=0 -s -w",
      "-o",
      builtSidecarPath,
      ".",
    ],
    {
      cwd: rtcSidecarRoot,
      env: {
        ...process.env,
        GOOS: "android",
        GOARCH: "arm64",
        CGO_ENABLED: "0",
      },
      stdio: "inherit",
    },
  );
  const preparedNodeModules =
    process.env.AUTOJS6_RELEASE_PRODUCTION_NODE_MODULES;
  const externalDependencies = Object.fromEntries(
    Object.entries(packageJson.dependencies || {}).filter(
      ([, spec]) => !(typeof spec === "string" && spec.startsWith("link:")),
    ),
  );
  const hasLinkedDependencies =
    Object.keys(externalDependencies).length !==
    Object.keys(packageJson.dependencies || {}).length;

  if (preparedNodeModules) {
    const resolvedNodeModules = path.resolve(preparedNodeModules);
    if (!fs.statSync(resolvedNodeModules).isDirectory()) {
      throw new Error(
        "Prepared production node_modules path is not a directory",
      );
    }
    fs.cpSync(resolvedNodeModules, path.join(releaseRoot, "node_modules"), {
      recursive: true,
      dereference: true,
    });
    fs.rmSync(path.join(releaseRoot, "node_modules", ".package-lock.json"), {
      force: true,
    });
  } else if (hasLinkedDependencies) {
    const stagingWorkspace = path.join(temporaryRoot, "staging-workspace");
    fs.mkdirSync(path.join(stagingWorkspace, "mobile"), { recursive: true });
    fs.mkdirSync(path.join(stagingWorkspace, "pc"), { recursive: true });
    for (const rootFile of ["pnpm-workspace.yaml", ".pnpm-config.json"]) {
      const srcPath = path.join(repositoryRoot, rootFile);
      if (fs.existsSync(srcPath)) {
        fs.copyFileSync(srcPath, path.join(stagingWorkspace, rootFile));
      }
    }
    fs.copyFileSync(
      path.join(repositoryRoot, "pc", "package.json"),
      path.join(stagingWorkspace, "pc", "package.json"),
    );
    fs.writeFileSync(
      path.join(stagingWorkspace, "mobile", "package.json"),
      `${JSON.stringify(
        {
          ...packageJson,
          dependencies: externalDependencies,
        },
        null,
        2,
      )}\n`,
    );
    fs.writeFileSync(
      path.join(stagingWorkspace, "pnpm-lock.yaml"),
      stripMobileLinkImportersFromLockfile(
        fs.readFileSync(path.join(repositoryRoot, "pnpm-lock.yaml"), "utf8"),
      ),
    );
    runPnpm(
      [
        "--config.node-linker=hoisted",
        "--filter",
        "one-autojs6-mobile",
        "deploy",
        "--prod",
        "--legacy",
        releaseRoot,
      ],
      { cwd: stagingWorkspace, stdio: "inherit" },
    );
  } else {
    runPnpm(
      [
        "--config.node-linker=hoisted",
        "--filter",
        "one-autojs6-mobile",
        "deploy",
        "--prod",
        "--legacy",
        releaseRoot,
      ],
      { cwd: repositoryRoot, stdio: "inherit" },
    );
  }
  const packagedDependencies = materializeLinkedDependencies(
    mobileRoot,
    packageJson.dependencies || {},
    path.join(releaseRoot, "node_modules"),
  );
  fs.writeFileSync(
    path.join(releaseRoot, "package.json"),
    `${JSON.stringify(
      {
        name: packageJson.name,
        version: packageJson.version,
        type: packageJson.type,
        main: "dist/client.js",
        dependencies: packagedDependencies,
      },
      null,
      2,
    )}\n`,
  );
  for (const removable of [
    "src",
    "test",
    "rtc-sidecar",
    "iphone-media",
    "bootstrap",
    "logs",
    "state",
    ".env",
    ".env.example",
    "autojs6-config.json",
    "autojs6-config.example.json",
    "README.md",
    "node_daemon.sh",
    "magisk_boot.sh",
    "tsconfig.json",
  ]) {
    fs.rmSync(path.join(releaseRoot, removable), {
      recursive: true,
      force: true,
    });
  }
  for (const developmentPackage of [
    "typescript",
    "tsx",
    "@types/node",
    "@types/ws",
  ]) {
    fs.rmSync(path.join(releaseRoot, "node_modules", developmentPackage), {
      recursive: true,
      force: true,
    });
  }
  const typesScopeDir = path.join(releaseRoot, "node_modules", "@types");
  if (
    fs.existsSync(typesScopeDir) &&
    fs.readdirSync(typesScopeDir).length === 0
  ) {
    fs.rmSync(typesScopeDir, { recursive: true, force: true });
  }
  for (const deployMetadata of [
    "node_modules/.bin",
    "node_modules/.modules.yaml",
    "node_modules/.pnpm/node_modules/.bin",
    "node_modules/dotenv/README.md",
    "node_modules/dotenv/README-es.md",
    "node_modules/ip-address/README.md",
  ]) {
    fs.rmSync(path.join(releaseRoot, deployMetadata), {
      recursive: true,
      force: true,
    });
  }
  fs.cpSync(path.join(mobileRoot, "dist"), path.join(releaseRoot, "dist"), {
    recursive: true,
  });
  const observerScriptsDirectory = path.join(mobileRoot, "src", "scripts");
  const packagedObserverScriptsDirectory = path.join(
    releaseRoot,
    "dist",
    "scripts",
  );
  for (const fileName of fs
    .readdirSync(observerScriptsDirectory)
    .filter((fileName) => fileName.endsWith(".js"))) {
    fs.copyFileSync(
      path.join(observerScriptsDirectory, fileName),
      path.join(packagedObserverScriptsDirectory, fileName),
    );
  }
  fs.cpSync(
    path.join(mobileRoot, "task-scripts"),
    path.join(releaseRoot, "task-scripts"),
    { recursive: true },
  );
  const packagedSidecarPath = path.join(
    releaseRoot,
    "bin",
    "rtc-datachannel-android-arm64",
  );
  fs.mkdirSync(path.dirname(packagedSidecarPath), { recursive: true });
  fs.copyFileSync(builtSidecarPath, packagedSidecarPath);
  fs.copyFileSync(videoPublisher, path.join(releaseRoot, "bin", "task-video-android-arm64"));
  fs.copyFileSync(path.join(mediaBridge, "dist", "iphone-media.jar"), path.join(releaseRoot, "bin", "task-media.jar"));
  const forbidden = listFiles(releaseRoot).filter(
    (filePath) =>
      /^(\.env|logs|state|test|src)(\/|$)/.test(filePath) ||
      (!filePath.startsWith("node_modules/") && filePath.endsWith(".ts")),
  );
  const missingObserverScripts = fs
    .readdirSync(observerScriptsDirectory)
    .filter((fileName) => fileName.endsWith(".js"))
    .filter(
      (fileName) =>
        !fs.existsSync(path.join(packagedObserverScriptsDirectory, fileName)),
    );
  if (missingObserverScripts.length > 0) {
    throw new Error(
      `Release is missing observer scripts: ${missingObserverScripts.join(", ")}`,
    );
  }
  for (const developmentPackage of ["typescript", "tsx", "@types/node"]) {
    if (
      fs.existsSync(path.join(releaseRoot, "node_modules", developmentPackage))
    ) {
      forbidden.push(`node_modules/${developmentPackage}`);
    }
  }
  if (forbidden.length > 0) {
    throw new Error(
      `Release contains forbidden files: ${forbidden.join(", ")}`,
    );
  }
  for (const relativeFilePath of listFiles(releaseRoot)) {
    const fullFilePath = path.join(releaseRoot, relativeFilePath);
    const stat = fs.lstatSync(fullFilePath);
    if (stat.isSymbolicLink()) {
      const targetContent = fs.readFileSync(fullFilePath);
      fs.unlinkSync(fullFilePath);
      fs.writeFileSync(fullFilePath, targetContent);
    } else if (stat.isFile() && stat.nlink > 1) {
      const content = fs.readFileSync(fullFilePath);
      fs.unlinkSync(fullFilePath);
      fs.writeFileSync(fullFilePath, content);
    }
  }
  const gitCommit =
    process.env.GITHUB_SHA ||
    execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repositoryRoot,
      encoding: "utf8",
    }).trim();
  const createdAt = new Date(
    execFileSync("git", ["show", "-s", "--format=%cI", gitCommit], {
      cwd: repositoryRoot,
      encoding: "utf8",
    }).trim(),
  ).toISOString();
  const files = Object.fromEntries(
    listFiles(releaseRoot).map((filePath) => [
      filePath,
      sha256(path.join(releaseRoot, filePath)),
    ]),
  );
  const manifest = {
    formatVersion: 1,
    releaseVersion,
    packageVersion: packageJson.version,
    gitCommit,
    createdAt,
    protocolVersion: 2,
    deploymentProtocolVersion: 1,
    minimumSupervisorVersion: "1.0.0",
    entrypoint: "dist/client.js",
    files,
  };
  const { parseReleaseManifest } = await import(
    pathToFileURL(path.join(mobileRoot, "dist", "release-manifest.js")).href
  );
  parseReleaseManifest(manifest);
  fs.writeFileSync(
    path.join(releaseRoot, "release-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  fs.mkdirSync(outputDirectory, { recursive: true });
  const archivePath = path.join(outputDirectory, `${releaseVersion}.tar.gz`);
  if (process.platform === "win32") {
    const fileListPath = path.join(temporaryRoot, "archive-files.txt");
    const tarPath = path.join(temporaryRoot, `${releaseVersion}.tar`);
    fs.writeFileSync(
      fileListPath,
      `${listArchiveEntries(releaseRoot).join("\n")}\n`,
    );
    execFileSync(
      "tar",
      [
        "--format",
        "ustar",
        "--uid",
        "0",
        "--gid",
        "0",
        "--uname",
        "root",
        "--gname",
        "root",
        "--mtime",
        "@0",
        "-cf",
        tarPath,
        "-C",
        releaseRoot,
        "-T",
        fileListPath,
      ],
      { stdio: "inherit" },
    );
    fs.writeFileSync(
      archivePath,
      zlib.gzipSync(fs.readFileSync(tarPath), { level: 9, mtime: 0 }),
    );
  } else {
    execFileSync(
      "tar",
      [
        "--sort=name",
        "--mtime=@0",
        "--owner=0",
        "--group=0",
        "--numeric-owner",
        "--hard-dereference",
        "-czf",
        archivePath,
        "-C",
        releaseRoot,
        ".",
      ],
      { stdio: "inherit" },
    );
  }
  assertArchiveHasNoLinks(archivePath);
  const archiveSha256 = sha256(archivePath);
  const metadata = {
    releaseVersion,
    artifactPath: archivePath,
    artifactSha256: archiveSha256,
    artifactSize: fs.statSync(archivePath).size,
    manifest,
  };
  const metadataPath = path.join(
    outputDirectory,
    `${releaseVersion}.metadata.json`,
  );
  fs.writeFileSync(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`);
  process.stdout.write(`${metadataPath}\n`);
} finally {
  fs.rmSync(temporaryRoot, { recursive: true, force: true });
}
