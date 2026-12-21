# 程序接口

业务命令见 [CLI 说明](cli.md)。HTTP 供本地网页工作流使用，Node 包提供读取 KML 和 SQLite 轨迹库的接口。

## Node API

使用 ESM，包内包含 `.d.ts` 类型声明：

```ts
import { readTrackData, openArchive, encodeTrackData } from "tracktool";

const data = await readTrackData("/数据/轨迹.kml");
for (const track of data.tracks) {
  for (const segment of track.segments) {
    console.log(segment.longitude, segment.latitude, segment.time_us);
  }
}
const archive = openArchive("/数据/归档/archive.sqlite3");
try {
  const entries = await archive.listEntries();
  const bytes = await archive.readBytes(entries[0].entry);
  const { data, sha256 } = await archive.readTrackData(entries[0].entry);
  console.log(bytes.length, sha256, JSON.stringify(encodeTrackData(data)));
} finally {
  await archive.close();
}
```

归档输入接受目录或 `.sqlite3` 文件；ZIP 需显式 import，不隐式解压创建数据库。成员完整路径精确匹配。每个读取操作使用独立一致 SQLite 快照；不能把多次调用当作同一个长事务。可以写派生索引，但不改原字节或内容修订。取消会终止相关 worker，`close()` 或 `await using` 释放资源。

`TrackData` 保留 source、name、track_tags、start_name、end_name，feature 的 index/placemark_id/name 和各 segment 边界。坐标为 `Float64Array`，时间为 `BigInt64Array` UTC 微秒；无整个数组为 `null`，部分高程缺失为 `NaN`，零高程仍是零。返回数组可由调用方修改。`readTrackData` 单文件上限 128 MiB，保持 XML 严格解析；绘图另有 200 万点/200 成员限制。

包只承诺根入口的这些 API；`dist/node/infrastructure/**` 属内部实现，不作为稳定调用接口。异常 `AppError` 包含 code 与业务消息；不要依赖完整消息的字面匹配。

`encodeTrackData()` 将轨迹编码为 schema 1 的 JSON 对象。坐标数组转为普通数组，微秒时间转为十进制字符串，缺失高程转为 `null`。

## 本地 HTTP

网页入口为 `/map`；面板通过 `panel` 查询参数选择。访问页面后，HTML 的 `meta[name="tracktool-token"]` 提供本次进程会话 token，API 请求必须带 `X-Tracktool-Token`，同源 Host/Origin 检查不变；重启后重新取 token。

归档任务的 `archive` 可指定 SQLite 文件的完整路径（例如 `/数据/trips.sqlite3`），也可传入包含 `archive.sqlite3` 的目录。旧独立文件任务可按 ID 读取记录和已有结果。

主要任务端点：

| 请求                                         | 作用                                                                                                                       |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/bootstrap`                         | 地图资源、公开配置与已保存的浏览地图样式                                                                                   |
| `POST /api/display`                          | 提交 `{style}`，保存浏览地图样式；文件位于状态目录（默认 `~/.local/state/tracktool/display.json`）                         |
| `GET /api/work/bootstrap`                    | 文件范围/归档/公开配置                                                                                                     |
| `POST /api/work/preview`                     | 提交 `{operation,inputs,archive?,output?,options}`，返回持久任务；网页 ZIP／聚合 KML 导出拒绝 `output`，由后台分配临时目录 |
| `GET /api/work/tasks/:id`                    | 状态、修订、进度、事件和结果                                                                                               |
| `POST /api/work/tasks/:id/apply`             | 确认已完成且未过期预览                                                                                                     |
| `POST /api/work/tasks/:id/cancel`            | 请求体 `{revision}`，避免取消旧状态                                                                                        |
| `POST /api/work/tasks/:id/retry`             | 普通任务建立新预览；版本编辑 apply 任务以原请求键重试，先回放已提交结果                                                    |
| `GET /api/work/tasks/:id/download?index=0`   | 下载该任务登记的结果文件；临时导出已下载或已清理后需重新导出                                                               |
| `POST /api/work/tasks/:id/download-complete` | 浏览器完整接收临时导出后提交 `{index}`，幂等记录下载完成并删除该文件                                                       |

网页的 `archive:rebuild` 任务通过 `options.collection` 选择地标组织方式和类别。例如 `{"singlePlacemark":true,"categories":["Default","Train"]}` 会生成 `Default.SinglePlacemark.kml` 和 `Train.SinglePlacemark.kml`，每个文件只有一个地标。单地标模式支持可选布尔值 `includePlacemarkSamples`，默认关闭。开启时，输出地标的 `ExtendedData/SchemaData` 会包含可归属到可见轨迹段的 `gx:SimpleArrayData`。同级的 `tt:sampleSource`（命名空间 `urn:tracktool:display:2`）以 `data` 和 `geometry` 两个本地片段引用关联数据与几何，区分不同轨迹的同名字段。`singlePlacemark` 为 `false` 时按年月分组，文件名为 `类别.kml`。类别须从 `Default`、`Train`、`Flight` 中至少选择一项。可选字段 `options.collection.rdpToleranceMeters` 是以米为单位的非负有限数，普通导出的两种布局均支持。省略或取 0 时保留全部点，正数按水平偏差逐段简化。提供 `options.entries` 时只汇总所选条目。将 `options.collection.omitEmptyCategories` 设为 `true` 可跳过所选范围内没有匹配条目的类别，默认关闭。省略 `collection` 时生成三类的两种布局，单地标文件沿用 `.Mobile.kml` 后缀。

轻量化导出可将 `options.collection` 设为 `{"singlePlacemark":true,"lightweight":true,"categories":["Train"]}`，生成 `Train.Lightweight.kml`。每个类别用一个地标收纳可见轨迹段和隧道连接线，每段为独立的 `LineString`。省略时间、独立点标记和扩展数据。省略 `rdpToleranceMeters` 或设为 0 时仅合并段内连续相同的输出坐标。设置正数时先按米逐段简化水平轨迹，保留端点和对应的海拔值（若开启），不简化隧道连接线。可选布尔值 `keepAltitude` 默认关闭，仅轻量化时可开启。轻量化要求 `singlePlacemark` 为 `true`，不允许开启 `includePlacemarkSamples`。

`GET /api/settings/export-cache` 返回网页轨迹导出缓存的服务端设置 `{"enabled":true,"capacityMiB":512,"readOnly":false}`，默认开启。`POST /api/settings/export-cache` 每次更新一项，传入 `{"enabled":false}` 可关闭缓存，传入 `{"enabled":true}` 可开启缓存，传入 `{"capacityMiB":256}` 可修改容量上限（0–4096 MiB 的整数）。保存后返回当前设置。瓦片和导出两项容量合计最多 4096 MiB，超限返回 400。设为 0 表示停用该项缓存。只读时写入返回 403。关闭后，新的网页导出和体积比较跳过缓存，已有缓存文件保留。

`POST /api/work/prepare-export` 为当前轨迹库准备导出内容。请求体为 `{}` 时准备全部轨迹，传入非空 `entries` 数组可限定条目。可选的 `encoding` 包含 `format` 和 `compression`，例如 `{"encoding":{"format":"zip-deflate","compression":"normal"}}`。ZIP 支持按当前档位预压缩，切换档位会替换对应条目的压缩数据。TAR.XZ 在正式导出时整体压缩。成功返回 `{"ok":true}`，不会创建任务或下载文件。关闭缓存时，此接口只校验请求参数，不准备轨迹。缓存不可用时仍可直接导出。

`POST /api/work/collection-sizes` 按当前轨迹库的同一快照比较网页普通聚合 KML 和轻量化 KML（不含海拔）。请求体示例为 `{"categories":["Default","Train"]}`，可附加 `entries` 指定非空的条目路径列表。可选字段 `omitEmptyCategories` 与聚合导出含义相同。返回两种导出的文件总字节数 `regularBytes` 和 `lightweightBytes`、匹配条目数 `matched`、各自跳过的条目数 `regularSkipped` 和 `lightweightSkipped`，以及是否包含相同条目 `sameEntries`。计算不会创建导出任务或生成下载文件。开启缓存时，两个接口与网页导出共用本机状态目录下的 `collection-cache`，每条轨迹最多保留一份完整 KML 和一份轻量化几何片段。断开请求会停止后续准备。缓存包含轨迹数据，不随轨迹库备份，停止服务后可删除，后续使用时会自动重建。

`GET /api/overview/catalog?version=…` 返回固定概览版本的 `version`、`archiveId`、`crs`、条目列表 `entries` 和按条目 ID 索引的空间范围 `fragments`。条目的 `sampling` 提供原始点数、分段顺序、隐藏段号和隧道端点段号，段号从 0 开始。切换坐标系时可附加 `&base=已有概览版本`。服务端确认同一归档修订和条目可复用时，响应以 `base` 代替 `entries`，仍返回新版本的空间范围。旧版本已失效时返回完整目录。

`POST /api/overview/samples` 接受 `{version, ids, index}`。每批 1–64 个不同条目，原始采样总计最多 20 万点。设置 `index: true` 返回按请求顺序排列的 `{hash, bytes}`，分别为 gzip 内容的 SHA-256 与压缩字节数，无法编码的条目为 `null`。忽略 `index` 时按顺序返回 4 字节小端长度和相应长度的 gzip 成员。每个成员包含版本化的 WGS84 坐标、分段、微秒时间、海拔与逐点读数。原始采样与显示规则分别存储。归档版本变化后需重新获取目录。

`POST /api/overview/packed` 接受 `{version, ids}`。每批 1–64 个不同的有效条目，合计最多 20 万点。响应为 `application/octet-stream`，按请求顺序为每项返回 4 字节小端无符号长度和相应长度的 gzip 数据，内容为无损 WGS84 显示几何。需要 GeoJSON 时使用 `GET /api/overview/entries/:id/geometry?version=…`。版本过期后应重新读取概览状态。

`GET /api/overview/entries/:id/current` 读取当前有效轨迹，返回同一快照下的 `archiveId`、`revision`、`entry`、`crs`（WGS84）和 `geometry`（按显示设置生成的 GeoJSON）。显示点数超过 20 万时，`geometry` 为 `null`。可与 `GET /api/overview` 已发布的 `archiveId` 和 `revision` 对照，判断概览是否已包含本次保存。

地图样式包含底图、深浅配色、地图要素、叠加层、电力图层和轨迹样式。`style.tracks.showTunnels` 控制所有行程的隧道连接线，缺省时显示。样式与出图文档按当前字段解析。

`archive:push` 支持 `options.importFiles: [{path, tag?, name?}]`：每个 `path` 必须唯一且属于本次 `inputs`，名称必须为不含路径分隔符的 KML 文件名，`tag` 必须是配置中已有的活动标签。逐文件标签会写入该文件的 `TrackTags`（网页上传场景即其暂存副本），并据此推导 `Default`、`Train` 或 `Flight` 分类；未指定时沿用文件原有标签。校验和实际导入使用同一设置。提交成功后，若 `auto_fill_locations` 未关闭且已配置 Google API key，会为本批新增轨迹创建独立的起终点行政区补全任务。入库结果立即可用，其他任务可继续执行。返回的 `output.locationTaskId` 可用于查询补全状态、查看错误日志或取消补全。补全失败、中断或取消后，可以对该任务调用 `retry`，已保存的端点会复用。新增轨迹的 `import_items` 包含 `entryId`，可直接打开轨迹详情。同一个入库预览重复调用 `apply` 会返回原提交任务，便于网络中断后查询结果。

预览和提交都先按最终 KML 的 SHA-256 查重，包含改标签后的内容。仅当哈希未命中且目标路径已占用时，才对同路径的库内各版本或批内文件做轨迹数据比对。与任一当前版本、保留的历史版本或本批已接受文件重复时，`import_items` 对应项的 `status` 为 `duplicate`，`reason` 标明匹配的文件名和来源。`duplicate.filename` 为匹配的文件名，`duplicate.kind` 为 `current`、`history` 或 `batch`。匹配库内版本时，`duplicate.version` 为版本号，`duplicate.hasMultipleVersions` 表示该轨迹是否保留了多个版本。匹配到活动条目时会返回 `entryId`，指向该条目的当前轨迹。批内重复项在提交后返回首份文件的 `entryId`。同路径文件经比对仍无法确认重复时返回 `conflict`。

网页 ZIP／聚合 KML 导出的 `output.temporary` 为 `true`。客户端应在完整接收文件后调用 `download-complete`，不能在仅收到响应头时确认。任务的 `downloadedFiles` 记录已确认的文件索引，`exportsCleaned` 表示整批临时文件已清理；未确认的结果保留最多 24 小时，下载中的文件暂缓清理，服务重启后继续清理到期结果。该机制不处理 CLI 输出或非临时文件。

HTTP 契约面向本地单用户应用，不是公网身份认证方案。上传暂存、预览、重试及取消方式见[网页使用说明](web-usage.md)。

## 版本化轨迹编辑

轨迹编辑请求的权威 schema 在 `src/shared/track-edit.ts`。轨迹路由只访问后台固定库，拒绝请求中的 SQLite 路径。归档结构必须为 schema 11。读取历史和原字节不恢复活动状态，也不重建索引。

| 请求                                                             | 作用                                                             |
| ---------------------------------------------------------------- | ---------------------------------------------------------------- |
| `GET /api/tracks?search=…&cursor=0`                              | 活动行程目录，每页 200 条                                        |
| `GET /api/tracks/:entryId?cursor=0`                              | 当前引用、展示设置及段清单，每页 500 段                          |
| `GET /api/tracks/:entryId/tag?version_id=…`                      | 指定版本原始 KML 中的活动标签                                    |
| `GET /api/tracks/:entryId/history?cursor=0`                      | 操作时间线，每页 50 条，包含操作名称、当时完整状态和当前状态标记 |
| `GET /api/tracks/:entryId/versions?cursor=0`                     | 历史版本，每页 50 个，包含展示快照                               |
| `GET /api/tracks/:entryId/versions/:versionId?presentation_id=…` | 固定历史版本的段与展示                                           |
| `GET /api/tracks/:entryId/versions/:versionId/raw`               | 所属历史版本原字节下载                                           |
| `GET /api/tracks/:entryId/sources?cursor=0`                      | 来源位置与段来源，每类每页 100 项                                |
| `GET /api/tracks/operations/:operationId`                        | 操作组前后引用及删除失效状态                                     |
| `GET /api/tracks/:entryId/geometry`                              | 当前展示的有界几何，用于编辑地图                                 |
| `POST /api/tracks/detect`                                        | 固定目标、段及阈值的候选断点/漂移范围，不改内容                  |
| `POST /api/tracks/edit-previews`                                 | 提交 EditRequest，返回 202 `{task_id,preview_id}`                |
| `GET /api/tracks/edit-previews/:previewId`                       | 已完成的持久预览清单和 SHA                                       |
| `GET /api/tracks/edit-previews/:previewId/geometry?index=0`      | 指定输出的展示几何                                               |
| `GET /api/tracks/edit-previews/:previewId/raw?index=0`           | 指定输出完整 KML                                                 |
| `POST /api/tracks/edit-previews/:previewId/apply`                | 提交 EditApply，返回 202 `{task_id}`；结果与冲突通过任务状态读取 |

EditRequest 为 `{schema:1,archive_id,target,sources:[],operation}`；target 含 entry_id/version_id/presentation_id/generation/sha256，额外来源固定历史引用省略 generation。operation 使用 kind 判别，支持 split_segment、prune、draw、presentation、split_journey、restore_version；restore_group 使用 `{schema:1,archive_id,operation:{kind:"restore_group",operation_id,expected:[完整引用]}}`。未知字段拒绝。

`draw` 通过 `after_segment_id` 指定插入位置（`null` 表示开头），`coordinates` 至少包含两个点，可选 `snap_start` 和 `snap_end` 引用原版本片段端点。提供 `import_kml` 时按文件重新校验并取坐标，不允许吸附。批量补绘可在首段之外提供 `additional_lines` 数组，每项使用相同的补绘字段，不含 `kind` 或嵌套数组。各段均引用原版本，同一位置按请求顺序插入。整批共用一次预览和应用，生成一个版本，校验失败时整批不写入。预览请求体上限为 32 MiB。

`split_segment` 可用 `gap_annotations` 随断开操作一起保存中断原因。每项含 `after_point_index` 和 `reason`（`tunnel` 或 `other`）。索引须出现在 `after_point_indices` 中，且每个索引最多标注一次。省略标注的断点显示为“未知”。

`POST /api/tracks/detect` 的 `kind: "gaps"` 要求时间间隔和直线距离同时达到门槛。若跳变前连续多点经纬度完全相同，检测和返回的 `seconds` 从首次记录该位置算起，`after_point_index` 仍指向跳变前的最后一个点。默认值为 120 秒和 500 米，可通过 `options.gapSeconds`、`options.gapMeters` 覆盖。响应包含按点序排列的 `after_point_indices` 和对应的 `candidates`。每项提供 `after_point_index`、`seconds`、`meters` 以及相对附近采样的 `time_ratio` 和 `distance_ratio`。缺少有效参考的倍数为 `null`。

`POST /api/tracks/detect` 的 `kind: "drift"` 优先使用当前片段的自带速度[查找漂移](drift-detection.md)，速度缺失、无效或无法逐点对齐时回退到 SeqScan。请求包含 `archive_id`、`target`、`segment_id`、`kind` 和可选的 `options`。省略 `options` 或传入 `{}` 使用默认值。旧的 `speedMps`、`jumpMeters`、`returnMeters`、`maxSeconds` 不再接受，传入会返回 400。

| 参数 | 默认值 | 含义 |
|---|---|---|
| `options.radiusMeters` | 20 | 速度模式的出发确认距离和最大偏离门槛，或 SeqScan 邻域半径。单位米，至少 0.01 |
| `options.minPoints` | 4 | 速度模式的停留区间最少点数（不含两端运动点），或 SeqScan 邻域最少点数（含自身）。整数且至少为 2 |
| `options.minStaySeconds` | 120 | 速度模式确认停留或出发的持续时间，或 SeqScan 最短累计停留时间。单位秒，正整数 |

响应形如 `{"ranges":[{"start":4,"end":6}]}`，表示第 5、6 个点为候选。范围按原始点序排列，索引从 0 开始，含起点、不含终点；无候选时返回 `{"ranges":[]}`。检测要求完整时间戳，时间倒退时从该点重新检测。结果需要人工复核，调用本身不修改轨迹。

`POST /api/tracks/:entryId/rollback/preview` 接收所选历史记录的 `operation_id`，返回目标、后续记录、删除数量、阻塞原因和 `request`。将该 `request` 原样提交到 `rollback/apply` 才会永久截断历史。事务内重新检查当前快照、删除范围和依赖，已变更的计划需要重新预览。`rollback/backup` 接收同一请求并下载当前库的完整 SQLite 快照。

EditApply 只含 `{schema:1,archive_id,preview_id,preview_sha256,request_key}`，路由 ID 必须一致，不接受客户端输出 KML。预览 24 小时有效；提交后的幂等结果不随预览过期。若服务在提交后、记录任务结果前退出，重启后会按归档回执恢复原任务的成功状态和结果。确认尚未提交的过期执行任务标为中断，可使用原请求键重试。任务错误可带 SOURCE_CHANGED、PREVIEW_EXPIRED、PREVIEW_CHANGED、IDEMPOTENCY_CONFLICT、RESTORE_DEPENDENCY_CHANGED。同步预览读取的过期为 410、冲突为 409，异步应用失败则在任务 error 中报告。

## 出图与导出

`POST /api/archive` 接收归档 `path`。传入 `summary: true` 可获取归档路径、库 ID、修订、条目数和分类。默认返回完整目录。

`POST /api/print` 接收 `{document}`。出图文档必填 `format: "tracktool-print"`、`version: 2`、`template: "overview"`、`templateVersion: 1`，以及 `archive`、`title`、`camera`、`frame`、`output`、`style` 和 `tracks: [{entry, sha256}]`。服务端在当前配置的轨迹库中按成员路径匹配轨迹，用概览矢量瓦片渲染 PNG，成功返回 `{job,warnings}`。传入取景时的 `overviewVersion` 后，若概览版本、归档路径或选中轨迹发生变化，请求会失败，需重新取景。省略该字段时，缺失的轨迹会跳过，更新的轨迹使用当前内容，变更通过 warnings 返回。

网页使用固定概览版本提交 `{document, scope}`，其中 `document.tracks` 为空数组。提供 `scope.ids` 时按条目 ID 出图，传入空对象 `scope: {}` 时使用该概览的全部可绘制轨迹。`POST /api/overview/selection-bounds` 的 `ids` 也可省略以计算全部轨迹范围。设置 `showTunnels: false` 时，取景范围排除所有隧道连接线。使用 `compact: true` 时返回 `bounds` 和 `count`，指定 `ids` 时还返回实际用于取景的 ID。

| 请求                           | 作用                                |
| ------------------------------ | ----------------------------------- |
| `POST /api/print/check-title`  | 校验标题长度、控制字符和字体字形    |
| `POST /api/print`              | 提交出图文档，返回 `{job,warnings}` |
| `GET /api/jobs/:id`            | 查询导出进度和结果摘要              |
| `GET /api/jobs/:id/png`        | 下载 PNG                            |
| `GET /api/exports?archive=...` | 列出当前进程内最近的导出结果        |

导出任务为进程内结果，至多保留 5 个，已完成任务 15 分钟后清理；重启失效。出图直接使用当前地图样式和轨迹库可见性，服务器不保存工程或草稿。展示 KML 仍由轨迹库聚合导出和 CLI 单条导出提供。

### 轨迹分析缓存

`GET /api/tracks/:entryId/analysis?sha256=<内容哈希>` 返回该条目所属内容版本的统计和抽样曲线。每次请求均检查内容与条目的归属，缓存命中也不能读取其他条目的任意对象。

可选参数 `source=auto`（默认）优先使用轨迹自带速度，缺失时逐段回退。`source=derived` 对全部轨迹段使用坐标和时间差，按需计算且不写入持久缓存。地图与速度图请求应使用相同的 `source`。切换来源不会改变统计值。

响应中的 `speed_source` 为 `recorded`（两步路逐点速度）、`derived`（区间估算）、`mixed` 或 `null`。速度单位为 km/h。`speed_range` 给出抽样前的最小值 `min`、自动上限 `max` 和完整上限 `full_max`，无速度时为 `null`。`max_kmh` 仍是最高有效区间速度。

默认曲线用于地图和海拔图。若 `sampled` 为真，绘制速度图时需在同一接口同时传入 `axis=distance` 或 `axis=time` 和 `pixels`（绘图区宽度，1 至 4096 的整数）。时间不完整时只能选里程。该请求从原始 KML 按横轴执行 M4，返回的 `samples` 专用于速度图。按连续区间分开取点，超过 32768 个输出点时会报告断点过多。此请求不会按屏幕宽度写入持久缓存。

默认请求使用 `track_analysis_cache`，以 `(sha256, parser_version, analysis_version, params_hash)` 定位；命中不解析原始 KML。同进程并发未命中共用一次计算；独立进程由联合主键保证不重复存行。结果成功后短事务写入，计算失败不落库；损坏缓存重算后替换。写入失败也返回计算结果。

前端收到结果之前显示“计算中...”，计算成功但必要数据缺失时显示“无数据”，请求失败显示“计算失败”并允许重试。已有前端缓存的值不被加载占位覆盖。

新入库和编辑后发布的新内容版本，会于发布事务内完成统计计算并写入缓存；相同内容与算法参数复用现有缓存。正常可解析轨迹的统计写入失败会回滚本次发布，避免入库成功但统计未保存。为兼容原始文件归档，无法解析的导入成员仍保留原字节，不伪造统计。

展示设置 `settings` 包含 `{schema:1,order,ignored,gaps}`；`gaps` 每项为 `{from,to,reason}`，`reason` 只接受 `tunnel` 或 `other`。缺少记录时显示为“未知”；不接受 `default_connect` 或逐处 `connect`。显隐偏好不属于编辑请求。
