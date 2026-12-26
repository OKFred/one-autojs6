/** Compile the one-shot Android codec bridge separately from the mobile task runtime. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const sdk = process.env.ANDROID_SDK_ROOT || process.env.ANDROID_HOME;
if (!sdk) throw new Error('Set ANDROID_SDK_ROOT or ANDROID_HOME');
const lib = join(sdk, 'platforms', 'android-33', 'android.jar');
const buildTools = join(sdk, 'build-tools');
const tools = readdirSync(buildTools)
  .filter((v) => /^\d+\.\d+\.\d+$/.test(v))
  .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
  .find((v) => existsSync(join(buildTools, v, 'lib', 'd8.jar')));
if (!tools || !existsSync(lib))
  throw new Error('Install Android platform 33 and Build Tools with D8');

/** Run local Java build tools, never install or launch a device process.
 * @param {string} tool JDK program.
 * @param {string[]} args Command arguments.
 * @returns {void} Throws if the program failed.
 */
function run(tool, args) {
  const bin = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', tool) : tool;
  const result = spawnSync(bin, args, {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
    timeout: 60000,
  });
  if (result.status !== 0) throw new Error(tool + ' failed');
}
const dist = join(root, 'dist');
mkdirSync(dist, { recursive: true });
const tmp = mkdtempSync(join(dist, 'compile-'));
try {
  const jar = join(dist, 'iphone-media.jar');
  run('javac', [
    '--release',
    '17',
    '-encoding',
    'UTF-8',
    '-cp',
    lib,
    '-d',
    tmp,
    'src/MediaBridge.java',
    'src/Calculator.java',
    'src/Pattern.java',
    'src/AccessUnits.java',
    'src/LiveVideo.java',
  ]);
  const classes = join(tmp, 'com', 'okfred', 'iphone');
  const files = readdirSync(classes)
    .filter((file) => file.endsWith('.class'))
    .map((file) => join(classes, file));
  run('javac', [
    '--release',
    '17',
    '-encoding',
    'UTF-8',
    '-cp',
    tmp,
    '-d',
    tmp,
    'test/BridgeTest.java',
    'test/LiveVideoTest.java',
  ]);
  run('java', ['-ea', '-cp', tmp, 'com.okfred.iphone.BridgeTest']);
  run('java', ['-ea', '-cp', tmp, 'com.okfred.iphone.LiveVideoTest',
    ...(process.argv[2] === '--dynamic' ? ['--dynamic'] : [])]);
  run('java', [
    '-cp',
    join(buildTools, tools, 'lib', 'd8.jar'),
    'com.android.tools.r8.D8',
    '--release',
    '--min-api',
    '29',
    '--lib',
    lib,
    '--output',
    jar,
    ...files,
  ]);
  console.log(jar);
} finally {
  if (dirname(tmp) === dist) rmSync(tmp, { recursive: true, force: true });
}
