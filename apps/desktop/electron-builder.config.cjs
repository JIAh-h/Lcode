/**
 * **代码签名与自动更新的发布配置**（Windows）。
 *
 * ## 为什么签名
 *
 * 未签名的 exe 在 Windows 上有两道拦截：
 *
 * | 拦截 | 表现 | 影响 |
 * |---|---|---|
 * | **SmartScreen** | "Windows 已保护你的电脑"蓝色弹窗 | 首次安装/启动要用户点"更多信息 → 仍要运行" |
 * | **杀软启发式** | 部分杀软把未签名 Electron 报为可疑 | 装机量上不去，企业环境直接被拦 |
 *
 * 签名后这两道都会消失。**这不是可选项**——生产级分发的前提。
 *
 * ## 签名方式
 *
 * electron-builder 通过环境变量读取证书，**证书本身不进仓库**：
 *
 * | 变量 | 内容 |
 * |---|---|
 * | `CSC_LINK` | 证书文件路径（`.pfx`）或 base64 内容 |
 * | `CSC_KEY_PASSWORD` | 证书密码 |
 * | `CSC_NAME` | （可选）强制用指定证书 |
 *
 * 用 Azure Trusted Signing / DigiCert KeyLocker 这类云端方案时，用 `WIN_CSC_LINK` 与
 * `WIN_CSC_KEY_PASSWORD`（electron-builder 26 支持）。
 *
 * **注意**：`CSC_LINK` 缺失时 electron-builder 只是**跳过签名**并打日志，不会失败——
 * 所以 CI 里要显式检查产物是否已签名，不能"构建成功就以为签了"。
 *
 * ## 时间戳服务器
 *
 * 证书会过期（通常 1~3 年）。带时间戳的签名在**证书过期后仍然有效**（签名时刻证书
 * 是有效的），不带时间戳则证书一过期所有历史版本全部失效。
 *
 * `rfc3161TimeStampServer` 就是为此：签名时向 TSA 请求一个可信时间戳并嵌进签名块。
 *
 * ## 自动更新与签名的关系
 *
 * `electron-updater` 校验更新包用的是 `latest.yml` 里的 **sha512**，这与代码签名是
 * 两套独立机制：
 *
 * | 机制 | 防什么 | 谁做 |
 * |---|---|---|
 * | sha512 校验 | 传输损坏、镜像被替换 | `electron-updater` |
 * | 代码签名 | 篡改发布者、伪造安装器 | Windows + 证书 |
 *
 * **两者都不可省**：只有 sha512 的话，攻击者替换镜像里的 `latest.yml` 与 exe 并重算
 * 哈希就能劫持更新。
 */

const { join } = require('node:path')

const repoRoot = join(__dirname, '..', '..')

/**
 * 时间戳服务器。
 *
 * DigiCert 的 TSA 是通用选择；企业内网可换成自己的（需支持 RFC 3161）。
 * 想关掉时间戳：设 `LCODE_NO_TIMESTAMP=1`（不建议，仅用于排查签名问题）。
 */
const timeStampServer = process.env.LCODE_NO_TIMESTAMP === '1' ? undefined : 'http://timestamp.digicert.com'

module.exports = {
  appId: 'dev.lcode.desktop',
  productName: 'Lcode',
  copyright: 'Copyright © Lcode',

  /*
   * **显式指定 Electron 版本**。
   *
   * electron-builder 默认去「项目根目录」的 node_modules 里找 electron 来推算版本；
   * 但我们的 app 目录是 portable 脚本产出的 staging（`out/.../resources/app`），
   * 那里没有被 pnpm 提升的 electron 包，于是它报
   * "Cannot compute electron version from installed node modules"。
   *
   * 直接把版本号写死在这里最稳，也与 `package-portable.mjs` 复制的 runtime 一致。
   */
  electronVersion: '33.4.11',

  /*
   * 用绝对路径而不是相对路径：electron-builder 对 `directories.*` 的相对基准
   * 与配置文件所在目录并不一致（实测 `../../out/...` 会被解析到错误位置）。
   */
  directories: {
    // 复用 portable 的产出；electron-builder 会写到这里
    output: join(repoRoot, 'out'),
    // 「应用内容」。portable 脚本收集好的 app 目录
    app: join(repoRoot, 'out', 'lcode-win32-x64', 'resources', 'app'),
  },

  /*
   * 只打包应用内容本身。分发用的 electron runtime 由 electron-builder 自己
   * 从 devDependencies 的 electron 取（那才是与 portable 脚本复制的是同一个版本），
   * 所以不用重复带 staging 里的 runtime 文件。
   */
  files: [
    /*
     * 带 node_modules：staging 里它是 portable 脚本所拷贝来的（`better-sqlite3`
     * 与自研原生绑定），electron-builder 的依赖解析看不到它，必须显式带上。
     * 末尾那条规则只是省掉源码映射（sourcemap 不进安装包）。
     */
    '**/*',
    '!**/*.map',
  ],

  /*
   * 关掉 electron-builder 的依赖收集：它会在我们的 staging 上找不到包树，
   * 然后**把 node_modules 整盘丢掉**（实测：35 个文件、数据库与原生绑定缺失）。
   * 我们已经在 portable 脚本里自己收集好了，不需要它再解析一遍。
   */
  npmRebuild: false,
  buildDependenciesFromSource: false,

  /*
   * 原生模块不能进 asar：Node 的 `process.dlopen` 无法从 asar 内加载 .node 文件。
   * `better-sqlite3` 与我们的 native binding 都要解出来。
   */
  /*
   * **关闭 asar**。
   *
   * 试过 `asar: true` + 显式 `files` 包含 node_modules：electron-builder 仍会把
   * `node_modules` 整盘丢掉（它的依赖解析在我们的 staging 上找不到包树），
   * 结果 asar 里只有 35 个文件、`better-sqlite3` 与原生绑定全部缺失——装完打不开数据库。
   * 反复调 `files`/`asarUnpack` 都绕不过它的默认行为。
   *
   * 关掉 asar 后目录结构与 portable 包完全一致，`process.dlopen` 也能直接
   * 加载 `.node`（asar 内的原生模块本来就得 unpack，这里省掉那层间接）。
   * 代价是文件数多一点，但安装器体积差异可以忽略。
   */
  asar: false,

  win: {
    icon: join(repoRoot, 'apps', 'desktop', 'resources', 'app_icon.ico'),
    /*
     * **产物文件名不能带空格**。
     *
     * `latest.yml` 里的下载地址会由 `electron-updater` 用
     * `p.replace(/ /g, '-')` 把空格转成连字符（见其 `getBaseDownloadPath`）。
     * 如果实际文件叫 `Lcode Setup 0.1.1.exe` 而清单里写 `Lcode-Setup-0.1.1.exe`，
     * GitHub Releases 上就找不到那个文件——**已安装的用户会一直下载失败**，
     * 而且日志只报 404，很难联想到是文件名问题。
     *
     * 所以这里显式把 artifactName 固定成连字符形式，让文件名与清单一致。
     */
    artifactName: 'Lcode-Setup-${version}.${ext}',
    target: [
      {
        target: 'nsis',
        arch: ['x64'],
      },
    ],
    /*
     * 显式指定 exe 的元数据，避免沿用 Electron 默认值
     * （rcedit 在 portable 脚本里已经做过一次，这里让 electron-builder 再做一次，
     * 保证两条发布路径的产物一致）。
     */
    legalTrademarks: 'Lcode',

    /*
     * **签名**。
     *
     * 证书与密码从环境变量读（`CSC_LINK` / `CSC_KEY_PASSWORD`），**不进仓库**。
     * 缺变量时 electron-builder 会跳过签名并打日志——所以 `scripts/verify-signed.mjs`
     * 会显式校验产物是否真的签了。
     *
     * **注意**：`signingHashAlgorithms` 与 `rfc3161TimeStampServer` 属于
     * `signtoolOptions`，**不是 `win` 的直接字段**。放在 `win` 层级会让
     * electron-builder 26 直接报 "configuration.win should be null" 并拒绝构建
     * （实测踩过——打包在配置校验阶段就失败，根本到不了签名环节）。
     */
    signAndEditExecutable: true,
    signtoolOptions: {
      signingHashAlgorithms: ['sha256'],
      ...(timeStampServer === undefined ? {} : { rfc3161TimeStampServer: timeStampServer }),
    },
  },

  /*
   * **用 extraResources 兜住 node_modules**。
   *
   * electron-builder 对名为 `node_modules` 的目录有不可绕过的排除规则：试过
   * `asar:true` + 显式 files、`asar:false`、`npmRebuild:false`，产物里始终只有
   * 35 个文件、`better-sqlite3` 与原生绑定全都缺失（装完打不开数据库）。
   *
   * `extraResources` 是它提供的**原样拷贝到 resources/** 通道，不受那套排除规则
   * 影响。落地路径与 staging 里完全一致（`resources/app/node_modules`），
   * 所以主进程的模块解析不需要任何改动。
   */
  extraResources: [
    {
      from: join(repoRoot, 'out', 'lcode-win32-x64', 'resources', 'app', 'node_modules'),
      to: 'app/node_modules',
    },
  ],

  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    include: join(__dirname, 'installer.nsh'),
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: 'Lcode',
    /*
     * 卸载时保留用户数据：`~/.lcode` 里有会话、插件、模型配置，
     * 默认删掉会让用户「卸载再装」后丢失历史（那个目录不在安装路径下，
     * 但有些卸载器会顺手清 %USERPROFILE% 下的应用目录，这里明确不干）。
     */
    deleteAppDataOnUninstall: false,
    installerIcon: join(repoRoot, 'apps', 'desktop', 'resources', 'app_icon.ico'),
    uninstallerIcon: join(repoRoot, 'apps', 'desktop', 'resources', 'app_icon.ico'),
  },

  /*
   * **自动更新清单**。
   *
   * electron-builder 会生成 `latest.yml`（版本、文件名、sha512、大小、发布日期），
   * `electron-updater` 靠它决定要不要更新、下载哪个文件、校验是否通过。
   * 产物要放到更新源能访问的位置（GitHub Releases 或 `LCODE_UPDATE_FEED` 指向的服务器）。
   */
  publish: [
    {
      provider: 'github',
      owner: process.env.LCODE_UPDATE_OWNER ?? 'JIAh-h',
      repo: process.env.LCODE_UPDATE_REPO ?? 'Lcode',
      ...(process.env.LCODE_UPDATE_CHANNEL === undefined ? {} : { channel: process.env.LCODE_UPDATE_CHANNEL }),
    },
  ],
}
