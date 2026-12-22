// 把 resources/dsh-runtime 打成单个 tar 供安装包分发。
//
// 为什么不直接让 electron-builder 复制目录：
//   electron-builder 对 extraResources 中的 node_modules 会套用「依赖树」处理逻辑，
//   结果整个 node_modules 一个文件都不会被复制（实测只复制出 package.json）。
//   改用一个 tar 文件分发可以完全绕开该行为。
//
// 产物：build/dsh-runtime.tar.gz（gzip 压缩：314MB → ~80-100MB）
//
// 为什么改 gzip：之前是未压缩 tar（314MB），交给 NSIS 做整体压缩。但 NSIS
// 对 tar 里 3.5 万个小文件逐个压缩效率低，最终安装包 ~240MB。改成 gzip tar.gz
// 后，文本/JS 文件 gzip 压缩率 3-4 倍，安装包直接砍半到 ~130-150MB。
// 解压端 bsdtar 自动识别 gzip，多线程并行解压速度影响极小（CPU 解压 vs 磁盘写）。
// 使用系统自带 tar.exe（Windows 10 1803+ 内置 bsdtar）。
//
// ⚠️ nightly 例外（DSH_RUNTIME_PLAIN_TAR=1）：源码编译的 nightly 运行时解压后约 9.6GB，
// gzip 压完仍有 ~2.9GB；electron-builder 把这个近乎不可压的 tar.gz 原样装进
// app-64.7z 后超过 2GB，NSIS 3.0.4.1 的 32 位 makensis.exe 对它做 CreateFileMapping
// 会报 "File: failed creating mmap of ...nsis.7z" 直接 exit 1。
// 改成未压缩 tar（文件名仍叫 dsh-runtime.tar.gz，以兼容 extraResources / 载荷校验 /
// 安装期解压器）：gzip 省下的 2GB 交给 7z 压，整包落到 2GB 以下；
// extract-runtime.cjs 按 gzip 魔数 1f8b 自动识别，纯 tar 走多线程索引解压，完全兼容。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const resourcesDir = path.join(root, 'resources');
const runtimeDir = path.join(resourcesDir, 'dsh-runtime');
const outFile = path.join(root, 'build', 'dsh-runtime.tar.gz');

if (!fs.existsSync(runtimeDir)) {
  console.error('[pack-runtime] 未找到 resources/dsh-runtime，请先执行 npm run prepare:runtime');
  process.exit(1);
}

fs.mkdirSync(path.dirname(outFile), { recursive: true });
if (fs.existsSync(outFile)) fs.rmSync(outFile, { force: true });

// 自检：运行时树里不允许有**符号链接**。
// 为什么：打包（bsdtar）与解压（内置解压器）这条链对符号链接支持很脆 ——
// pnpm 的 isolated 布局会把 node_modules 里大量包做成指向 .pnpm/ 的符号链接，
// 一旦链接在打包/解压途中被丢掉，装出来的运行时就会**静默缺包**：
// 实测 nightly 10.4.8 装完 dsh 起不来，报 Cannot find package 'semver'。
// 所以这里提前拦下，让人去改 fetch-nightly 的 --config.node-linker=hoisted。
const links = findSymlinks(runtimeDir, 8);
if (links.length) {
  console.error('[pack-runtime] 运行时树里存在符号链接，打包后会被丢掉：');
  for (const l of links) console.error('  · ' + path.relative(root, l));
  console.error('[pack-runtime] 请改用扁平布局（pnpm: --config.node-linker=hoisted），或把链接物化成真目录。');
  process.exit(1);
}

const plainTar = process.env.DSH_RUNTIME_PLAIN_TAR === '1';
console.log(
  plainTar
    ? '[pack-runtime] 正在打包 dsh-runtime.tar.gz（nightly 未压缩 tar，交给 7z 压缩以避开 NSIS 2GB 限制）…'
    : '[pack-runtime] 正在打包 dsh-runtime.tar.gz（gzip 压缩，约 1-2 分钟）…',
);

// 必须使用 Windows 自带的 bsdtar：Git Bash / MSYS 自带的 GNU tar 会把
// "D:\..." 这类路径中的冒号当成远程主机名（报 "Cannot connect to D: resolve failed"）。
const tarExe =
  process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar';

const res = spawnSync(
  tarExe,
  [plainTar ? '-cf' : '-czf', outFile, '-C', resourcesDir, 'dsh-runtime'],
  {
    stdio: 'inherit',
    shell: false,
  },
);

if (res.status !== 0) {
  console.error(
    `[pack-runtime] tar 打包失败（exit=${res.status}）。需要系统自带 ${tarExe}（Windows 10 1803+）。`,
  );
  process.exit(res.status ?? 1);
}

function findSymlinks(dir, limit = 8) {
  const out = [];
  const stack = [dir];
  while (stack.length && out.length < limit) {
    const d = stack.pop();
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      let st;
      try { st = fs.lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink()) { out.push(p); if (out.length >= limit) break; continue; }
      if (e.isDirectory()) stack.push(p);
    }
  }
  return out;
}

const mb = (fs.statSync(outFile).size / 1024 / 1024).toFixed(1);
console.log(`[pack-runtime] 完成：build/dsh-runtime.tar.gz (${mb} MB)`);
