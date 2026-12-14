// 打包「热更新壳」：把编译产物 out/ 打成 build/hot-shell.tar，并打印 sha256 / size。
//
// 用法：
//   npm run build                       # 先编译
//   node scripts/pack-hot.mjs --version 1.1.1 --base 1.1.0
//
// 产物直接填到云端 JSON 的 hot 字段：
//   "hot": {
//     "version": "1.1.1",
//     "baseVersion": "1.1.0",
//     "url": "https://你的域名/hot-1.1.1.tar",
//     "sha256": "<脚本打印>",
//     "size": <脚本打印>
//   }
//
// 说明：
//   - 热更新包主体是外壳代码（main + preload + renderer，约 200KB），
//     不含 dsh 运行时（269MB）与 Electron，所以客户端只需重启即可生效。
//   - 除壳代码外还可以携带 resources/ 下的资源（内置插件、内置工具、解压器、
//     更新配置、图标等），客户端更新时会把这些文件**就地落位**到安装目录的
//     resources/（覆盖改动、删除新版已移除的旧文件，不在热壳目录留副本）。
//     默认只带体积很小的 extract-runtime.cjs；大件按需开启：
//       --with-plugins                带上内置插件 resources/dsh-plugins（8.7MB）
//       --with-tools                  带上内置 Git/Python resources/tools（65MB）
//       --resources <a,b,c>           带上任意 resources/ 下的文件或目录（可重复）
//   - baseVersion 必须等于客户端**已安装的版本**（app.asar 里的版本）；
//     baseVersion 不匹配时客户端会自动忽略热更新、改走完整安装包。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  return v && !v.startsWith('--') ? v : fallback;
}

function argAll(name) {
  const out = [];
  for (let i = 2; i < process.argv.length; i++) {
    const v = process.argv[i + 1];
    if (process.argv[i] === `--${name}` && v && !v.startsWith('--')) out.push(v);
  }
  return out;
}

const version = arg('version', pkg.version);
// baseVersion 是「最低支持的已安装版本」，不是"必须等于"。
// 默认取 package.json 的 config.hotMinBaseVersion（= 最早支持热更新的版本），
// 这样每次发版只管 --version，客户端会自动爬上来，不用再手工配比基线。
const baseVersion = arg('base', pkg.config?.hotMinBaseVersion ?? version);
const staging = path.join(root, 'build', 'hot-staging');

// 系统 tar（打包与读 manifest 都用它；不可用时回退到 tar npm 包）
const tarExe =
  process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar';

// ── 0) 幂等：同 (version, baseVersion) 变体已存在就跳过 ──────────────────────
// 文件名只带内容哈希、不带 base，没法从名字区分「前向壳」（base = 本线起点）
// 与「降级壳」（base = beta/dev），所以必须读包内 hot-manifest.json 判断。
// 不做这层去重，发版脚本每重跑一次就多一个同版本新哈希的包：feed.hot 越挂越多、
// 每个 350KB 还要重复上传 Pages（builtAt 每次都变 → 哈希必然不同）。
function findExistingVariant(v, base) {
  const dir = path.join(root, 'build');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.startsWith(`hot-shell-${v}-`) && n.endsWith('.tar'));
  } catch {
    return null;
  }
  for (const name of names) {
    try {
      const res = spawnSync(tarExe, ['-xOf', path.join(dir, name), './hot-manifest.json'], {
        encoding: 'utf8',
        timeout: 10000,
      });
      if (res.status !== 0 || !res.stdout) continue;
      const m = JSON.parse(res.stdout);
      if (m.version === v && m.baseVersion === base) return path.join(dir, name);
    } catch {
      /* 读不出来就当没找到，继续找下一个 */
    }
  }
  return null;
}

if (!process.argv.includes('--force')) {
  const dup = findExistingVariant(version, baseVersion);
  if (dup) {
    console.log(`[pack-hot] 已存在同变体热壳：${path.basename(dup)}`);
    console.log(`[pack-hot] version=${version} baseVersion=${baseVersion} → 跳过（要强制重打加 --force）`);
    process.exit(0);
  }
}

// ── 1) 准备暂存目录 ─────────────────────────────────────────────────────────
if (!fs.existsSync(path.join(root, 'out', 'main', 'boot.js'))) {
  console.error('[pack-hot] 未找到 out/main/boot.js，请先执行 npm run build');
  process.exit(1);
}

fs.rmSync(staging, { recursive: true, force: true });
fs.mkdirSync(staging, { recursive: true });

for (const dir of ['main', 'preload', 'renderer', 'assets']) {
  const from = path.join(root, 'out', dir);
  if (fs.existsSync(from)) fs.cpSync(from, path.join(staging, dir), { recursive: true });
}

// 桌面适配补丁**必须一起打包**：热壳只能换 out/，而安装目录里的
// desktop-patch.yml 是覆盖不掉的（Program Files 无写权限、也不该改）。
// 不带上的话，热壳里新增的插件行（insert）永远到不了已装用户 ——
// 表现就是「外壳升上去了，但设置页少一节、新插件不生效」。
// 客户端侧由 paths.desktopPatchFile() 优先读热壳自带的这份。
const patchSrc = path.join(root, 'resources', 'desktop-patch.yml');
if (fs.existsSync(patchSrc)) {
  fs.copyFileSync(patchSrc, path.join(staging, 'desktop-patch.yml'));
} else {
  console.warn('[pack-hot] 警告：找不到 resources/desktop-patch.yml，热壳将沿用安装目录里的旧补丁');
}

// ── 1b) 可选资源载荷（让热更新也能改动运行时要用的资源）──────────────────────
// 客户端更新时会把 <热壳>/resources/ 下的每项就地同步到安装目录 resources/ 的
// 同名位置（覆盖旧文件、删除新版已移除的文件），随后删掉载荷副本，不留两份。
// 默认只带一个很小的应用自带文件，其余按需用上面的开关挑选。
const DEFAULT_RESOURCES = ['extract-runtime.cjs'];
const resourceArgs = [];
for (const v of [...argAll('resource'), ...argAll('resources')]) {
  for (const part of String(v).split(',')) {
    const s = part.trim();
    if (s) resourceArgs.push(s);
  }
}
if (process.argv.includes('--with-plugins')) resourceArgs.push('dsh-plugins');
if (process.argv.includes('--with-tools')) resourceArgs.push('tools');
// desktop-patch.yml 已按老布局放在壳根（客户端两种位置都认），这里不重复带
const resources = [...new Set([...DEFAULT_RESOURCES, ...resourceArgs])].filter(
  (r) => r !== 'desktop-patch.yml',
);
for (const rel of resources) {
  if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) {
    console.error(`[pack-hot] 非法资源路径：${rel}`);
    process.exit(1);
  }
  const from = path.join(root, 'resources', rel);
  if (!fs.existsSync(from)) {
    console.error(`[pack-hot] 找不到资源：resources/${rel}`);
    process.exit(1);
  }
  const to = path.join(staging, 'resources', rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true });
  console.log(`[pack-hot] 携带资源：resources/${rel}`);
}

// 热更新包自己的元信息：客户端据此判断版本与兼容性
fs.writeFileSync(
  path.join(staging, 'hot-manifest.json'),
  JSON.stringify(
    {
      version,
      baseVersion,
      builtAt: new Date().toISOString(),
      resources,
    },
    null,
    2,
  ),
);

// ── 2) 打成 tar ──────────────────────────────────────────────────────────────
// 注意：文件名里带内容哈希。因为静态托管那边对这些包设了长缓存/immutable，
// 同名文件换了内容会导致 CDN 一直吐旧包（实测踩过），所以内容变 → 文件名就变。
//
// 打包方式：优先用系统 tar.exe；如果不可用（被安全软件/shim 阻断、返回 null），
// 回退到 Node 原生 tar 打包（用 tar npm 包，客户端也用同一个库解压）。
const tmpTar = path.join(root, 'build', `.hot-shell-${version}.tmp.tar`);
fs.rmSync(tmpTar, { force: true });

let tarOk = false;
try {
  const probe = spawnSync(tarExe, ['--version'], { encoding: 'utf8', timeout: 5000 });
  tarOk = probe.status === 0;
} catch {
  tarOk = false;
}

if (tarOk) {
  const res = spawnSync(tarExe, ['-cf', tmpTar, '-C', staging, '.'], { stdio: 'inherit' });
  if (res.status !== 0) {
    console.error(`[pack-hot] tar 打包失败（exit=${res.status}）`);
    process.exit(res.status ?? 1);
  }
} else {
  // 回退：用 tar npm 包（项目已依赖，客户端解压也用它）
  console.log('[pack-hot] 系统 tar 不可用，回退到 Node tar 包');
  const tar = await import('tar');
  await tar.c({ file: tmpTar, cwd: staging, portable: true }, ['.']);
}

const buf = fs.readFileSync(tmpTar);
const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
const outFile = path.join(root, 'build', `hot-shell-${version}-${sha256.slice(0, 8)}.tar`);
fs.rmSync(outFile, { force: true });
fs.renameSync(tmpTar, outFile);

// ── 3) 校验 + 打印云端 JSON 片段 ────────────────────────────────────────────
const kb = (buf.length / 1024).toFixed(1);
const files = [];
(function walk(dir, rel) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) walk(abs, path.join(rel, e.name));
    else files.push(path.join(rel, e.name).split(path.sep).join('/'));
  }
})(staging, '');
fs.rmSync(staging, { recursive: true, force: true });

console.log(`\n[pack-hot] 完成：build/${path.basename(outFile)}（${kb} KB，${files.length} 个文件）`);
console.log(`[pack-hot] version=${version}  baseVersion=${baseVersion}`);
console.log(`[pack-hot] 携带资源：${resources.join('、') || '（无）'}`);
console.log('\n填到云端 JSON 里：');
console.log(
  JSON.stringify(
    { hot: { version, baseVersion, url: `https://你的域名/${path.basename(outFile)}`, sha256, size: buf.length } },
    null,
    2,
  ),
);
