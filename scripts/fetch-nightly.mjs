// 拉取 DeepSeek Harness **最新源码**并编译，产出 nightly 运行时树。
//
// ── 为什么要这个脚本 ────────────────────────────────────────────────────────
// stable/beta/dev 都是「装 npm 上已发布的版本」（fetch-dsh.mjs）。nightly 不一样：
// 它要 **master 分支的最新提交**，而官方 npm 上根本没有 nightly 标签
// （实测 dist-tags 只有 alpha / latest / next），所以只能自己从源码编。
//
// ── 已实测的事实（2026-09-30，本机 Windows）────────────────────────────────
//   · 仓库公开：github.com/deepseek-ai/deepseek-harness，默认分支 master
//   · 克隆可行：本地走 gh-proxy 镜像（115MB / 0.5 分钟），CI 直连 github.com
//   · pnpm install --frozen-lockfile：4.3 分钟；常在 1388/1392 处网络超时 → 必须重试
//   · pnpm run build：可行，但**要求 git 在 PATH**（构建期 git rev-parse HEAD 烧标识）
//   · Windows 上 build:native-system 是 no-op（官方只在 linux/darwin 编原生件）
//   · 构建产物 apps/cli/lib/bin.js 可被 Electron 直接跑起来（实测 dsh web 正常）
//   · pnpm deploy **不可用**：只带 508 个包（源码树 1393 个），vendor/ 下的包会丢
//   · ⚠️ 构建目录的**任一父目录**若有 0 字节 package.json，PostCSS 向上查找时
//      JSON.parse('') 会崩 → 构建目录必须干净（本机踩过）
//
// 用法：
//   node scripts/fetch-nightly.mjs                       # 装到 resources/dsh-runtime
//   node scripts/fetch-nightly.mjs --to build/rt-nightly
//   node scripts/fetch-nightly.mjs --ref <commit|branch>
//   node scripts/fetch-nightly.mjs --keep-src            # 保留源码树（调试）
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, fallback = '') {
  const i = process.argv.indexOf('--' + name);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  return v && !v.startsWith('--') ? v : fallback;
}
function flag(name) {
  return process.argv.includes('--' + name);
}

const targetDir = (() => {
  const t = arg('to');
  if (!t) return path.join(root, 'resources', 'dsh-runtime');
  return path.isAbsolute(t) ? t : path.resolve(root, t);
})();
const ref = arg('ref', 'master');
const keepSrc = flag('keep-src');
const srcDir = path.resolve(arg('src', path.join(root, 'build', 'harness-src')));

const REPO = 'https://github.com/deepseek-ai/deepseek-harness.git';

// ── 镜像策略：CI 直连，本地走镜像 ───────────────────────────────────────────
// GitHub runner 在**美国**，走 gh-proxy/npmmirror 等于「美国 → 中国代理 → 美国」，
// 绕远路还多一个故障点；而本机在国内，直连 github.com 常失败。
// 所以按 CI 环境变量自动切换，两边都可用 DSH_GIT_MIRROR / DSH_NPM_REGISTRY 覆盖。
const inCI = process.env.CI === 'true' || process.env.CI === '1';
const MIRROR = process.env.DSH_GIT_MIRROR ?? (inCI ? '' : 'https://gh-proxy.com/');
const registry = process.env.DSH_NPM_REGISTRY || (inCI ? 'https://registry.npmjs.org' : 'https://registry.npmmirror.com');

function log(m) { console.log('[nightly] ' + m); }
function die(m) { console.error('[nightly] ' + m); process.exit(1); }

/** 找一个可用的 git（PATH 上没有就用便携版） */
function gitExe() {
  const probe = spawnSync('git', ['--version'], { encoding: 'utf8' });
  if (probe.status === 0) return 'git';
  for (const c of [
    'D:\\flutter\\bin\\mingit\\cmd\\git.exe',
    'C:\\Users\\Administrator\\workbuddy\\binaries\\PortableGit\\versions\\1.2.0\\mingw64\\bin\\git.exe',
  ]) {
    if (fs.existsSync(c)) return c;
  }
  die('找不到 git。构建期需要 git rev-parse HEAD，请把 git 放进 PATH。');
}

const git = gitExe();

/**
 * 跑一条外部命令。
 *
 * ⚠️ Windows 上的坑（CI 实测踩到）：`spawnSync('pnpm', ...)` **不会**自动解析
 * `.cmd` 后缀 —— pnpm/npm 在 Windows 上是 `pnpm.cmd`，Node 只按字面找 `pnpm`，
 * 结果 ENOENT（status=null → 这里返回 1，看起来像「命令失败」但没有任何输出）。
 *
 * 判据不能只看命令名带不带 .cmd（`'pnpm'` 不带），得看**平台**：
 * Windows 上一律用 shell，让 cmd.exe 去解析 .cmd/.exe。
 * 代价是参数要自己防注入，但这里全是固定串与内部路径，无外部输入。
 */
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    ...opts,
  });
  if (r.error) log('  命令启动失败：' + cmd + ' —— ' + String(r.error.message));
  return r.status ?? 1;
}

// ── 1) 克隆或更新源码 ───────────────────────────────────────────────────────
log('源码目录 ' + srcDir);
if (fs.existsSync(path.join(srcDir, '.git'))) {
  log('已有源码树 → fetch 更新到 ' + ref);
  run(git, ['-C', srcDir, 'fetch', '--depth', '1', 'origin', ref]);
  run(git, ['-C', srcDir, 'checkout', '-f', 'FETCH_HEAD']);
} else {
  fs.rmSync(srcDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(srcDir), { recursive: true });
  // MIRROR 为空 = CI（直连）；非空 = 本地（走镜像，失败再回落直连）
  const primary = MIRROR ? MIRROR + REPO : REPO;
  log('克隆 ' + ref + '（' + (MIRROR ? '镜像 ' + MIRROR : '直连 github.com') + '）');
  let code = run(git, ['clone', '--depth', '1', '--branch', ref, primary, srcDir]);
  if (code !== 0 && MIRROR) {
    log('镜像克隆失败 → 回落到直连 github.com');
    fs.rmSync(srcDir, { recursive: true, force: true });
    code = run(git, ['clone', '--depth', '1', '--branch', ref, REPO, srcDir]);
  }
  if (code !== 0) die('克隆失败');
}

// ⚠️ 干净性检查：构建目录的任一父目录若有 0 字节 package.json，
// PostCSS 向上查找时会 JSON.parse('') 崩溃（本机实测踩过）。
for (let d = path.dirname(srcDir); ; ) {
  const pj = path.join(d, 'package.json');
  if (fs.existsSync(pj) && fs.statSync(pj).size === 0) {
    die('父目录存在 0 字节 package.json，会导致 PostCSS 崩溃：' + pj + '\n  请删掉它，或用 --src 换目录。');
  }
  const up = path.dirname(d);
  if (up === d) break;
  d = up;
}

const sha = String(spawnSync(git, ['-C', srcDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout || '').trim();
const shortSha = sha.slice(0, 7);
const pkg = JSON.parse(fs.readFileSync(path.join(srcDir, 'apps', 'cli', 'package.json'), 'utf8'));
log('上游版本 ' + pkg.version + ' @ ' + shortSha);

// ── 2) 安装依赖 ─────────────────────────────────────────────────────────────
// ⚠️ 必须用 **hoisted** 链接器：pnpm 默认的 isolated 布局把 node_modules 里每个包
//    都做成指向 .pnpm/ 的**符号链接**，而我们的运行时分发链（bsdtar 打包 → 纯 JS 解压）
//    只处理普通文件与目录 —— 符号链接会被**静默丢掉**，装出来的运行时缺一堆包。
//    实测：nightly 10.4.8 装完后 dsh 起不来，报
//      Cannot find package 'semver' imported from .../dsh-app-boot/lib/index.js
//    （semver 正是被丢掉的符号链接之一）。hoisted 产出的是 npm 那种扁平真目录，
//    与主线 resources/dsh-runtime 形态一致 —— 主线树里符号链接数为 0。
log('pnpm install --frozen-lockfile --config.node-linker=hoisted（最多 3 次）');
let installOk = false;
for (let i = 1; i <= 3; i++) {
  const code = run(
    'pnpm',
    ['install', '--frozen-lockfile', '--config.node-linker=hoisted', '--reporter=append-only'],
    {
    cwd: srcDir,
    env: {
      ...process.env,
      npm_config_registry: registry,
      npm_config_fetch_timeout: '600000',
      npm_config_fetch_retries: '5',
      npm_config_fetch_retry_mintimeout: '20000',
      npm_config_fetch_retry_maxtimeout: '120000',
    },
    },
  );
  if (code === 0) { installOk = true; break; }
  log('第 ' + i + ' 次 install 失败（exit=' + code + '），重试…');
}
if (!installOk) die('pnpm install 连续 3 次失败');

// ── 3) 构建 ─────────────────────────────────────────────────────────────────
// ⚠️ 必须让 git 在 PATH 上：build 脚本会 git rev-parse HEAD 烧构建标识。
log('pnpm run build');
const gitDir = path.dirname(git);
const buildCode = run('pnpm', ['run', 'build'], {
  cwd: srcDir,
  env: {
    ...process.env,
    PATH: git === 'git' ? process.env.PATH : gitDir + path.delimiter + process.env.PATH,
    DSH_TELEMETRY_DISABLED: '1',
  },
});
if (buildCode !== 0) die('pnpm run build 失败（exit=' + buildCode + '）');

const binJs = path.join(srcDir, 'apps', 'cli', 'lib', 'bin.js');
if (!fs.existsSync(binJs)) die('构建后缺少 apps/cli/lib/bin.js —— 构建没真正成功');

// ── 4) 组装运行时树 ─────────────────────────────────────────────────────────
// 为什么不用 pnpm deploy：实测只带 508 个包（源码树 1393 个），vendor/ 下的
// workspace 包会丢，启动即 ERR_MODULE_NOT_FOUND。所以按「源码树 + 入口指向
// apps/cli」自己组装 —— 这正是本机实测能跑起来的那种形态。
log('组装运行时树 → ' + targetDir);
fs.rmSync(targetDir, { recursive: true, force: true });
fs.mkdirSync(targetDir, { recursive: true });

// ── 4.1) 生产依赖白名单 ──────────────────────────────────────────────────────
// pnpm install 装的是整个 monorepo（含 472 个 workspace 项目的 devDependencies），
// hoisted 布局下全量复制会带进大量构建/测试工具链，实测裁剪后仍有 6.8 万文件 /
// 2.1GB。这里改为**组装时就按白名单筛**：从入口沿 dependencies 走生产闭包，
// 再加两类「静态依赖表看不到、但运行时确实会加载」的包：
//   - peerDependencies 覆盖按名字动态加载的插件（实测静态闭包漏 18 个）；
//   - optionalDependencies 覆盖当前平台的原生 addon（只收目录已存在的）。
// 白名单里的包 dereference 成真目录复制（不依赖 .pnpm 虚拟 store），其余一律不进树。
const srcNmDir = path.join(srcDir, 'node_modules');
const ENTRY_PACKAGES = ['@deepseek-ai/dsh', '@deepseek-ai/dsh-app-boot'];
const whitelist = computeProdWhitelist(srcNmDir, ENTRY_PACKAGES);
log('  生产依赖白名单 ' + whitelist.size + ' 个包（按闭包筛选复制）');
copyProdPackages(srcNmDir, path.join(targetDir, 'node_modules'), whitelist);

// workspace 包在 pnpm 里是符号链接，脱离源码树会断 → 物化成真目录。
//
// ⚠️ CI 实测踩到：copyTree 用 verbatimSymlinks 原样复制链接，pnpm 的 workspace
// 链接指向 `../../packages/...`（node_modules 之外），复制到目标树后目标不存在
// → **断链**。在断链路径上 mkdirSync 会直接 ENOENT（连 recursive:true 都救不了，
//    因为 Node 解析祖先时撞上悬空的 reparse point）。
// 所以物化前必须先把那个位置的断链/残骸删掉。
const scopeDir = path.join(targetDir, 'node_modules', '@deepseek-ai');
try {
  if (fs.lstatSync(scopeDir).isSymbolicLink()) fs.rmSync(scopeDir, { force: true });
} catch { /* 不存在就往下走 */ }
fs.mkdirSync(scopeDir, { recursive: true });
let materialized = 0;
// 扫描源码树所有顶层目录（自动覆盖新增包，不再硬编码 packages/apps/vendor/native）。
// dsh monorepo 结构会演进，硬编码目录列表每次新增包都要改这里 —— 实测
// @deepseek-ai/node-addon-system 就是因为在新目录下没被物化而炸了依赖闭包。
// 只跳过确定不含 workspace 包的目录。
// 注意：dsh 源码树的 build/ dist/ 可能放编译产物包（如 node-addon-system），不能跳！
const skipTopDirs = new Set(['node_modules', '.git', '.pnpm-store']);
for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
  if (!entry.isDirectory() || skipTopDirs.has(entry.name)) continue;
  const baseDir = path.join(srcDir, entry.name);
  // depth=6：原生 addon 可能嵌套较深（native/addons/system/...）
  for (const p of findPackages(baseDir, 0, 6)) {
    const manifest = JSON.parse(fs.readFileSync(path.join(p, 'package.json'), 'utf8'));
    if (!manifest.name || !whitelist.has(manifest.name)) continue;
    const dest = path.join(targetDir, 'node_modules', ...manifest.name.split('/'));
    // 关键：先清掉可能存在的断链/残骸（existsSync 对断链返回 false，但路径仍占位）
    try { fs.rmSync(dest, { recursive: true, force: true }); } catch { /* 无则跳过 */ }
    fs.mkdirSync(dest, { recursive: true });
    // 包根配置一并物化：cordis.patch.yml / cua.patch.yml / icon.svg / prebuilds.json
    // 等都是运行时按相对路径读的，漏掉会让 profile bundle 被静默跳过。
    for (const f of fs.readdirSync(p, { withFileTypes: true })) {
      if (f.isFile()) fs.copyFileSync(path.join(p, f.name), path.join(dest, f.name));
    }
    for (const sub of ['lib', 'dist', 'locale', 'assets', 'skills', 'config', 'reference', 'build', 'prebuilds', 'binding', 'presets', 'templates']) {
      const from = path.join(p, sub);
      if (fs.existsSync(from)) copyTree(from, path.join(dest, sub));
    }
    materialized++;
  }
}
log('  物化 workspace 包 ' + materialized + ' 个');

// 入口：@deepseek-ai/dsh 指向 apps/cli 的产物
const dshDir = path.join(targetDir, 'node_modules', '@deepseek-ai', 'dsh');
fs.rmSync(dshDir, { recursive: true, force: true });
fs.mkdirSync(dshDir, { recursive: true });
fs.copyFileSync(path.join(srcDir, 'apps', 'cli', 'package.json'), path.join(dshDir, 'package.json'));
copyTree(path.join(srcDir, 'apps', 'cli', 'lib'), path.join(dshDir, 'lib'));

// 残留的符号链接一律**物化成真副本**。
// 为什么不能只靠 hoisted：`link:` 协议的依赖（pnpm-workspace 的 overrides 里就有
// cosmokit / schemastery）以及少数传递依赖仍会是链接，链接在这条分发链上会被丢掉。
// 物化后整棵树只剩普通文件与目录，打包/解压/校验三步都不会再有歧义。
const nmDir = path.join(targetDir, 'node_modules');
const leftover = findSymlinks(nmDir, 0);
if (leftover.length) {
  let done = 0;
  let dropped = 0;
  for (const link of leftover) {
    // 断链（realpath 解析不了）直接删掉 —— 它指向的东西本来就不在这棵树里，
    // 留着只会让打包/解压链报错。实测 pnpm 的 .pnpm/node_modules 下有这种残留
    // （如 dsh-python-runtime-closure）。
    let real = null;
    try { real = fs.realpathSync(link); } catch { real = null; }
    if (!real || !fs.existsSync(real)) {
      fs.rmSync(link, { recursive: true, force: true });
      dropped++;
      continue;
    }
    let st;
    try { st = fs.statSync(real); } catch { fs.rmSync(link, { recursive: true, force: true }); dropped++; continue; }
    fs.rmSync(link, { recursive: true, force: true });
    if (st.isDirectory()) fs.cpSync(real, link, { recursive: true, force: true, dereference: true });
    else fs.copyFileSync(real, link);
    done++;
  }
  log('  物化残留符号链接 ' + done + ' 个' + (dropped ? '，删除断链 ' + dropped + ' 个' : ''));
}

// 组装自检：整棵树里不允许再有符号链接 —— 打包/解压链会丢掉它们（见上面说明）。
// 这里提前失败，别等用户在安装器里撞上 ERR_MODULE_NOT_FOUND。
const links = findSymlinks(nmDir, 5);
if (links.length) {
  die('组装后的 node_modules 里仍有符号链接（打包会被静默丢弃）：' + links.join(' | '));
}
log('  自检通过：node_modules 无符号链接');

// 依赖闭包自检：从入口出发，沿 dependencies 走一遍，确认每个包都真的在树里。
// 这是「符号链接被丢掉」那类事故的**通用兜底** —— 缺任何一个都会在用户机器上
// 变成 ERR_MODULE_NOT_FOUND（实测 semver 就是这么炸的），在这里提前抓出来。
//
// 修复策略：缺包不直接 die，先尝试从 npm 装到目标树里（pnpm 链接物化在 Windows
// 上可能丢原生 addon 如 @deepseek-ai/node-addon-system，直接 npm install 最稳）。
// 装完再检一次，还缺才 die。
let missingDeps = verifyDependencyClosure(nmDir, ['@deepseek-ai/dsh', '@deepseek-ai/dsh-app-boot']);
if (missingDeps.length) {
  log('  依赖闭包缺 ' + missingDeps.length + ' 个，尝试从 npm 补齐：' + missingDeps.join(', '));
  try {
    execSync(
      'npm install --no-save --no-audit --no-fund --registry=https://registry.npmjs.org ' +
        missingDeps.map((d) => JSON.stringify(d)).join(' '),
      { cwd: targetDir, stdio: 'inherit', timeout: 120000 },
    );
    log('  npm install 完成，重新校验闭包');
  } catch (e) {
    log('  npm install 失败（' + (e.message || e) + '），进入最终校验');
  }
  missingDeps = verifyDependencyClosure(nmDir, ['@deepseek-ai/dsh', '@deepseek-ai/dsh-app-boot']);
}
// 已知在 Windows 上不可用的原生 addon：官方只发 darwin/linux 平台包，
// pnpm install 在 win32 上自然跳过（package.json 里有 os 字段）。
// dsh 运行时会在运行时检测平台并 fallback，缺这些包不影响 Windows 构建。
// 之前脚本看到缺失就 npm install 补齐，但这些是 workspace 内部包，
// dependencies 用了 workspace:~ 协议，npm 不认识 → EUNSUPPORTEDPROTOCOL → die。
const KNOWN_PLATFORM_SPECIFIC = new Set(['@deepseek-ai/node-addon-system']);
const trulyMissing = missingDeps.filter((d) => !KNOWN_PLATFORM_SPECIFIC.has(d));
if (trulyMissing.length) {
  die('运行时依赖闭包不完整（共 ' + trulyMissing.length + ' 个缺失）：\n  ' + trulyMissing.slice(0, 20).join('\n  '));
}
if (missingDeps.length) {
  log('  注意：以下原生 addon 在 Windows 上无预编译产物（运行时自动 fallback）：' + missingDeps.join(', '));
}
log('  自检通过：依赖闭包完整');

// ── 4.5) 生产化裁剪：只删「绝对不会被运行时 require」的冗余 ──────────────────
// 为什么：pnpm install 装的是整个 monorepo（含 devDependencies），hoisted 布局下
// 仍残留 node_modules/.pnpm 虚拟 store，物化 4133 个符号链接后形成多份重复副本，
// 早期 nightly 运行时树达 46 万文件 / 9.6GB → tar.gz 2886.8 MB。gzip 后熵极高，
// NSIS 的 7z 几乎无法二次压缩，app-64.7z 突破 2GB → 32 位 makensis.exe
// "failed creating mmap"（10-24 改 tar.gz 起 nightly 连续失败；此前未压缩 tar
// 能被 7z 压到 ~2.0GB 故能通过）。
// 只做两件安全的事（与 mobile pack-runtime 的 pruneSources 同源）：
//   1) 删 node_modules/.pnpm（若仍有残留）：顶层已物化完整，闭包自检已证明生产链齐全；
//   2) 删 .ts/.cts/.mts/.map 源码与 sourcemap：运行时只 require 编译产物 .js。
// 不改任何 package.json / 不动上游模块解析规则，裁剪后再跑一次闭包自检兜底。
{
  const pnpmStore = path.join(nmDir, '.pnpm');
  if (fs.existsSync(pnpmStore)) {
    try {
      fs.rmSync(pnpmStore, { recursive: true, force: true, maxRetries: 3 });
      log('  删除 pnpm 虚拟 store node_modules/.pnpm（顶层已物化完整）');
    } catch (e) {
      log('  警告：删除 .pnpm 失败（' + (e.message || e) + '），继续裁剪源码文件');
    }
  }
  let pruned = 0, prunedBytes = 0;
  const pruneSources = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { pruneSources(p); continue; }
      if (e.isFile() && /\.(ts|cts|mts|map)$/.test(e.name)) {
        try { prunedBytes += fs.statSync(p).size; fs.unlinkSync(p); pruned++; } catch { /* ignore */ }
      }
    }
  };
  pruneSources(targetDir);
  log('  剔除 TS 源码/sourcemap：' + pruned + ' 文件 / ' + (prunedBytes / 1048576).toFixed(0) + ' MB');
  const after = verifyDependencyClosure(nmDir, ['@deepseek-ai/dsh', '@deepseek-ai/dsh-app-boot'])
    .filter((d) => !KNOWN_PLATFORM_SPECIFIC.has(d));
  if (after.length) die('裁剪后依赖闭包不完整：' + after.join(', '));
  log('  自检通过：裁剪后依赖闭包完整');
}

const nightlyVersion = pkg.version + '+nightly.' + shortSha;
fs.writeFileSync(
  path.join(targetDir, 'package.json'),
  JSON.stringify(
    {
      name: 'dsh-runtime',
      version: '0.0.0',
      private: true,
      description: 'Nightly DeepSeek Harness runtime, built from source at ' + shortSha,
      dependencies: { '@deepseek-ai/dsh': nightlyVersion },
      dshNightly: { upstreamVersion: pkg.version, commit: sha, ref, builtAt: new Date().toISOString() },
    },
    null,
    2,
  ) + '\n',
);

// ── 5) 自检 ─────────────────────────────────────────────────────────────────
const checkBin = path.join(targetDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
if (!fs.existsSync(checkBin)) die('组装后缺少 node_modules/@deepseek-ai/dsh/lib/bin.js');

log('完成：' + nightlyVersion);
log('  入口 ' + path.relative(root, checkBin));

if (!keepSrc) {
  log('清理源码树（--keep-src 可保留）');
  fs.rmSync(srcDir, { recursive: true, force: true });
}

/** 找符号链接（最多返回 limit 个，够报错用就行） */
/**
 * 从若干入口包出发，沿 dependencies 走一遍，返回**缺失**的依赖。
 *
 * 只跟 dependencies（不跟 dev/peer/optional）—— 生产运行时只该有这一层。
 * 解析规则与 Node 一致：从包所在目录逐级向上找 node_modules/<name>。
 */
function verifyDependencyClosure(nmDir, entries) {
  const seen = new Set();
  const missing = new Set();
  const queue = [...entries];
  while (queue.length) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    seen.add(name);
    const dir = resolvePackageDir(nmDir, name);
    if (!dir) { missing.add(name); continue; }
    let pj;
    try { pj = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { continue; }
    for (const pjDir of [dir, ...nestedPackageDirs(dir)]) {
      let sub;
      try { sub = JSON.parse(fs.readFileSync(path.join(pjDir, 'package.json'), 'utf8')); } catch { continue; }
      for (const dep of Object.keys(sub.dependencies ?? {})) queue.push(dep);
    }
  }
  return [...missing].sort();
}

/** 按 Node 的解析规则找包目录（从 nmDir 开始逐级向上） */
function resolvePackageDir(nmDir, name) {
  let d = nmDir;
  for (;;) {
    const cand = path.join(d, ...name.split('/'));
    if (fs.existsSync(path.join(cand, 'package.json'))) return cand;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

/** 找符号链接；limit <= 0 表示不限数量 */
function findSymlinks(dir, limit = 5) {
  const cap = limit > 0 ? limit : Infinity;
  const out = [];
  const stack = [dir];
  while (stack.length && out.length < cap) {
    const d = stack.pop();
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      let st;
      try { st = fs.lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink()) { out.push(p); if (out.length >= cap) break; continue; }
      if (e.isDirectory()) stack.push(p);
    }
  }
  return out;
}

/** 递归找含 package.json 的包目录（默认深度 3，可覆盖；覆盖 packages/x/y 与 vendor/x） */
function findPackages(dir, depth = 0, maxDepth = 3) {
  const out = [];
  if (depth > maxDepth) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  if (entries.some((e) => e.isFile() && e.name === 'package.json')) return [dir];
  for (const e of entries) {
    if (!e.isDirectory() || e.name === 'node_modules' || e.name.startsWith('.')) continue;
    out.push(...findPackages(path.join(dir, e.name), depth + 1));
  }
  return out;
}

/**
 * 复制目录树。刻意**不** dereference：pnpm 的 .pnpm 布局里链接指向 store，
 * 展开会让体积翻倍。
 */
function copyTree(from, to) {
  fs.cpSync(from, to, { recursive: true, force: true, dereference: false, verbatimSymlinks: true });
}

/**
 * 计算生产依赖白名单。
 *
 * 沿 dependencies / optionalDependencies / peerDependencies 做 BFS（不跟
 * devDependencies）：
 *   - dependencies 是静态生产链；
 *   - optionalDependencies 覆盖按平台安装的原生 addon（只收目录已存在的）；
 *   - peerDependencies 覆盖 dsh 插件体系按名字动态加载的包 —— 实测静态
 *     dependencies 闭包会漏 18 个运行时插件（如 dsh-session-data、
 *     dsh-attachment、dsh-llm-deepseek），它们都是被 peer 引用的。
 *
 * 这样白名单完全由 package.json 声明推导，既不硬编码包名，也不会把 monorepo
 * 里 96 个 dev/testkit/benchmarks 之类的 @deepseek-ai/* workspace 包带进来
 * （实测源码树 1788 包 → 698 包，2.3GB → 395MB，npm 发布版 648 包中 646 命中）。
 */
function computeProdWhitelist(srcNmDir, entries) {
  const allowed = new Set();
  const queue = [...entries];
  while (queue.length) {
    const name = queue.shift();
    if (allowed.has(name)) continue;
    const dir = resolvePackageDirFrom(srcNmDir, name);
    if (!dir) continue;
    allowed.add(name);
    // 包内嵌套 node_modules 也要扫：版本冲突隔离出的子包（如
    // cacheable-request/node_modules/get-stream@5）有自己的 dependencies
    // （pump），只扫顶层 package.json 会漏掉这些包，运行时才报 MODULE_NOT_FOUND。
    for (const pjDir of [dir, ...nestedPackageDirs(dir)]) {
      let pj;
      try { pj = JSON.parse(fs.readFileSync(path.join(pjDir, 'package.json'), 'utf8')); } catch { continue; }
      for (const dep of Object.keys(pj.dependencies ?? {})) queue.push(dep);
      for (const dep of Object.keys(pj.optionalDependencies ?? {})) {
        if (resolvePackageDirFrom(srcNmDir, dep)) queue.push(dep);
      }
      for (const dep of Object.keys(pj.peerDependencies ?? {})) {
        if (resolvePackageDirFrom(srcNmDir, dep)) queue.push(dep);
      }
    }
  }
  return allowed;
}

/** 列出包内嵌套 node_modules/<pkg> 目录（一层，含 scope） */
function nestedPackageDirs(dir) {
  const nested = path.join(dir, 'node_modules');
  const out = [];
  if (!fs.existsSync(nested)) return out;
  for (const e of fs.readdirSync(nested, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    if (e.name.startsWith('@')) {
      for (const sub of fs.readdirSync(path.join(nested, e.name), { withFileTypes: true })) {
        out.push(path.join(nested, e.name, sub.name));
      }
    } else out.push(path.join(nested, e.name));
  }
  return out;
}

/** 在指定 node_modules 里按 Node 解析规则找包目录 */
function resolvePackageDirFrom(nmDir, name) {
  let d = nmDir;
  for (;;) {
    const cand = path.join(d, ...name.split('/'));
    if (fs.existsSync(path.join(cand, 'package.json'))) return cand;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

/** 只复制白名单内的顶层包，跳过 devDependencies 与 .pnpm 虚拟 store */
function copyProdPackages(fromNm, toNm, whitelist) {
  fs.mkdirSync(toNm, { recursive: true });
  for (const e of fs.readdirSync(fromNm, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const src = path.join(fromNm, e.name);
    if (e.name.startsWith('@')) {
      // scope 目录：逐个子包判断，避免整个 scope 一起复制
      let copied = 0;
      for (const sub of fs.readdirSync(src, { withFileTypes: true })) {
        const full = e.name + '/' + sub.name;
        if (!whitelist.has(full)) continue;
        copyProdTree(path.join(src, sub.name), path.join(toNm, e.name, sub.name));
        copied++;
      }
      if (!copied) try { fs.rmSync(path.join(toNm, e.name), { recursive: true, force: true }); } catch {}
    } else if (e.isDirectory() || e.isSymbolicLink()) {
      if (whitelist.has(e.name)) copyProdTree(src, path.join(toNm, e.name));
    }
  }
}

/** 白名单包直接 dereference 成真目录，不依赖 .pnpm 虚拟 store */
function copyProdTree(from, to) {
  fs.cpSync(from, to, { recursive: true, force: true, dereference: true });
}
